"""Operation-scoped Linux process supervisor. Control uses framed JSON only."""
import base64
import ctypes
import errno
import fcntl
import hashlib
import json
import os
import re
import selectors
import shutil
import signal
import struct
import stat
import subprocess
import sys
import tempfile
import termios
import time
import tomllib
from collections import deque
from contextlib import contextmanager

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from artifacts import Toolchain, OutputTarget

MAX_FRAME = 32 * 1024 * 1024
CAPTURE = 1024 * 1024
MAX_INPUT_SCANS = 4
INOTIFY_EVENT = struct.Struct('iIII')
IN_MODIFY, IN_OPEN, IN_MOVED_FROM, IN_MOVED_TO, IN_CREATE, IN_DELETE = 0x02, 0x20, 0x40, 0x80, 0x100, 0x200
IN_DELETE_SELF, IN_MOVE_SELF, IN_IGNORED = 0x400, 0x800, 0x8000
IN_ONLYDIR, IN_DONT_FOLLOW, IN_ISDIR = 0x01000000, 0x02000000, 0x40000000


def source_parents(name):
    while os.sep in name:
        name = name.rsplit(os.sep, 1)[0]
        yield name


class OperationCancelled(Exception):
    pass


class InputsChanged(ValueError):
    def __init__(self, message, paths):
        super().__init__(message)
        self.paths = paths


class InputScanLimit(ValueError):
    pass


class ManifestUnavailable(ValueError):
    pass


def runtime_directory():
    parent = '/run/user/' + str(os.getuid())
    st = os.stat(parent, follow_symlinks=False)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise ValueError('A private user runtime directory is required.')
    result = parent + '/mognitio-vscode-operations'
    try:
        os.mkdir(result, 0o700)
    except FileExistsError:
        pass
    st = os.stat(result, follow_symlinks=False)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise ValueError('The operation runtime directory is unsafe.')
    return result


def boot_id():
    with open('/proc/sys/kernel/random/boot_id', encoding='ascii') as stream:
        return stream.read().strip()


def root_key(root):
    st = os.stat(root)
    return hashlib.sha256((str(st.st_dev) + ':' + str(st.st_ino)).encode()).hexdigest()


def pending(root):
    prefix = root_key(root) + '-'
    for name in os.listdir(runtime_directory()):
        if not name.startswith(prefix) or not name.endswith('.json'):
            continue
        filename = os.path.join(runtime_directory(), name)
        try:
            fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, encoding='utf-8') as stream:
                record = json.load(stream)
            if record['boot'] != boot_id() or record['state'] == 'complete':
                os.unlink(filename)
                continue
            return 'A previous operation has not confirmed descendant cleanup. Restart the operating system or verify the previous operation before retrying.'
        except (OSError, ValueError, KeyError):
            return 'A previous operation recovery record cannot be verified.'
    return None


class SourceWatch:
    """One queue per launch attempt, shared by enumeration, diagnostics and publication."""

    def __init__(self, root, libc, selector, send):
        self.send = send
        self.invalidated = None
        self.root_only = False
        self.root = root
        self.libc = libc
        self.selector = selector
        self.paths = {}  # watch descriptor -> (project-relative directory, present at launch)
        self.pending = set()
        self.phase = 'launch'
        self.manifest_replaced = False
        self.changed = set()
        self.error = None
        fd = self.libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
        if fd < 0:
            self.error = OSError(ctypes.get_errno(), 'Cannot monitor source directories.')
            self.stream = None
        else:
            self.stream = os.fdopen(fd, 'rb', buffering=0)
            try:
                selector.register(self.stream, selectors.EVENT_READ, self)
            except OSError as error:
                self.stream.close()
                self.stream = None
                self.error = error

    def close(self):
        if self.stream:
            self.selector.unregister(self.stream)
            self.stream.close()
            self.stream = None

    def watch(self, path, initial):
        if not self.stream or self.error or self.root_only:
            return
        fd = self.stream.fileno()
        mask = IN_MODIFY | IN_OPEN | IN_MOVED_FROM | IN_MOVED_TO | IN_CREATE | IN_DELETE | IN_ONLYDIR | IN_DONT_FOLLOW
        if not initial:
            before = os.lstat(path)
        else:
            mask |= IN_DELETE_SELF | IN_MOVE_SELF
        wd = self.libc.inotify_add_watch(fd, os.fsencode(path), mask)
        if wd < 0:
            error = OSError(ctypes.get_errno(), 'Cannot monitor source directory.', path)
            if path != self.root and isinstance(error, FileNotFoundError):
                raise error
            if path == self.root and error.errno in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP, errno.ESTALE):
                self.invalidate_links('root')
            self.error = error
            return
        relative = os.path.relpath(path, self.root)
        self.paths[wd] = relative, initial
        if not initial:
            # A file may have come and gone during registration. An empty
            # listing cannot recover the contents of an unstable directory.
            self.pending.add(relative)
            after = os.lstat(path)
            if not os.path.samestat(before, after) or before.st_mtime_ns != after.st_mtime_ns:
                self.changed.add(relative + os.sep)

    def detach(self, relative):
        # A watch follows a moved inode. Ignore queued descendant events as
        # soon as the parent reports that this subtree left its old path.
        for wd, (path, initial) in list(self.paths.items()):
            if path == relative or path.startswith(relative + os.sep):
                if initial:
                    self.changed.add(relative + os.sep)
                self.pending.discard(path)
                self.paths.pop(wd)
                self.libc.inotify_rm_watch(self.stream.fileno(), wd)

    def invalidate_links(self, reason='inputs'):
        # A stronger observation must survive both event order and read boundaries.
        severity = (None, 'inputs', 'entry', 'root')
        if severity.index(reason) > severity.index(self.invalidated):
            self.send({'type': 'invalidated', 'reason': reason})
            self.invalidated = reason

    def draining(self, items):
        # Our own directory and file opens also occupy the inotify queue.
        # Consume events throughout both launch and final verification.
        for index, item in enumerate(items):
            if index and index % 512 == 0:
                self.poll()
            yield item

    def poll(self):
        # Process arrivals while the CLI runs. A directory reported as empty
        # can acquire and lose inputs before the next command checkpoint.
        listing = None
        try:
            while self.stream:
                events = self.stream.read(65536)
                if events:
                    self.observe(events, listing)
                elif self.pending:
                    # Drain earlier opens before each listing, including those
                    # of nested directories discovered by the previous listing.
                    listing = self.pending.pop()
                    try:
                        collect_sources(self.root, self.changed, set(), self, subtree=listing)
                    except (ValueError, OSError):
                        self.changed.add(listing + os.sep)
                else:
                    break
                # A retry must report every observed path through the last
                # drain. After launch a conclusive change needs only the root
                # watch to retain entry and membership evidence.
                if self.error or self.manifest_replaced or (self.changed and self.changed != {'mognitio.toml'}):
                    # Bound the tail under churn. Even after an error, it may
                    # include root loss or overflow in a later buffer.
                    queued = ctypes.c_int()
                    fcntl.ioctl(self.stream, termios.FIONREAD, queued)
                    while queued.value > 0:
                        tail = self.stream.read(min(queued.value, 65536))
                        if not tail:
                            break
                        queued.value -= len(tail)
                        self.observe(tail, listing)
                    self.pending.clear()
                    self.root_only = self.phase != 'launch'
                    break
        except OSError as error:
            self.error = error
        if self.error:
            # Even the first registration must cover history inherited
            # from previous commands, including the manifest.
            self.invalidate_links('entry')
            self.close()
        elif self.changed:
            self.invalidate_links()
        return self.changed

    def observe(self, events, listing):
        offset = 0
        while offset < len(events):
            wd, mask, _, size = INOTIFY_EVENT.unpack_from(events, offset)
            offset += INOTIFY_EVENT.size
            name = os.fsdecode(events[offset:offset + size].rstrip(b'\0'))
            offset += size
            if wd == -1:  # IN_Q_OVERFLOW covers both sources and the manifest.
                self.invalidate_links('entry')
                self.error = ValueError('Input monitor overflow. Select the project and confirm the operation again.')
                continue
            parent, _ = self.paths.get(wd, (None, None))
            if parent == '.' and mask & (IN_MOVE_SELF | IN_DELETE_SELF | IN_IGNORED):
                self.invalidate_links('root')
                self.error = ValueError('The project root changed. Select the project again.')
                continue
            if mask & IN_IGNORED:
                self.paths.pop(wd, None)
                continue
            if parent is None or (self.root_only and parent != '.'):
                continue
            if mask & IN_OPEN and not (self.phase == 'compile' and name and mask & IN_ISDIR):
                continue
            if not name:
                self.changed.add(parent + os.sep)
                continue
            if parent == '.' and name not in ('src', 'mognitio.toml'):
                continue
            relative = name if parent == '.' else os.path.join(parent, name)
            if mask & IN_ISDIR:
                if mask & IN_OPEN:
                    # A child may be opened and removed before the first listing
                    # of its parent. Keep that boundary through the next drain,
                    # excluding our own open of the directory being listed.
                    if relative != listing and (relative in self.pending or parent in self.pending or parent == listing):
                        self.changed.add(relative + os.sep)
                elif mask & (IN_DELETE | IN_MOVED_FROM):
                    self.detach(relative)
                elif mask & IN_MOVED_TO:
                    self.changed.add(relative + os.sep)
                elif mask & IN_CREATE:
                    try:
                        self.watch(os.path.join(self.root, relative), False)
                    except OSError:
                        self.changed.add(relative + os.sep)
            elif name.endswith('.mgn') or relative == 'mognitio.toml':
                if relative == 'mognitio.toml' and not mask & IN_MODIFY:
                    self.manifest_replaced = True
                self.changed.add(relative)


def collect_sources(root, actual, unvisited, monitor, *, initial=False, subtree=None):
    # Subscribe before listing each directory. A new name is then either in
    # the listing or queued, including in previously empty directories.
    source = os.path.join(root, subtree or 'src')
    try:
        directory = os.lstat(source)
    except FileNotFoundError:
        if subtree:
            raise
        return
    if not stat.S_ISDIR(directory.st_mode):
        raise ValueError('Unsafe source directory.')

    def walk_error(error):
        raise error

    if initial:
        monitor.watch(source, True)
    walk = os.walk(source, onerror=walk_error, followlinks=False)
    if not subtree:
        walk = monitor.draining(walk)
    for parent, directories, files in walk:
        if any(os.path.islink(os.path.join(parent, name)) for name in directories + files):
            raise ValueError('Source links are not supported.')
        relative = os.path.relpath(parent, root)
        unvisited.discard(relative)
        unvisited.update(os.path.join(relative, name) for name in directories)
        actual.update(os.path.join(relative, name) for name in files if name.endswith('.mgn'))
        if initial or subtree:
            for name in directories:
                monitor.watch(os.path.join(parent, name), initial)
        if subtree:
            # Children are pending until their own pre-subscription opens
            # have been checked. Never descend into them here.
            return


class Supervisor:
    def __init__(self, root, operation):
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,100}', operation):
            raise ValueError('Invalid operation identifier.')
        self.root = os.path.realpath(root)
        self.root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
        self.root_identity = os.fstat(self.root_fd)
        # Keep all project I/O and the child's cwd on the same open directory.
        # The final dot lets IN_DONT_FOLLOW check the directory, not the proc
        # link. The original workspace path remains a separate identity check.
        self.project_dir = f'/proc/self/fd/{self.root_fd}/.'
        self.workspace = root
        self.operation = operation
        self.sequence = 0
        self.incoming = bytearray()
        self.outgoing = deque()
        self.queued = 0
        self.closed = False
        self.cancelled = False
        self.finished = False
        self.executed = False
        self.publication_folders = None
        self.protection_pending = False
        self.observation_pending = False
        self.cancel_reason = None
        self.expected_entry = None
        self.shutdown_acknowledged = False
        self.toolchain = None
        self.target = None
        self.source_events = None
        self.active = None
        self.records_started = False
        self.cleanup_confirmed = True
        self.gate = None
        self.approved = False
        self.selector = selectors.DefaultSelector()
        for fd in (0, 1):
            os.set_blocking(fd, False)
        self.selector.register(0, selectors.EVENT_READ, 'control')
        self.root_key = root_key(self.project_dir)
        self.record_path = os.path.join(runtime_directory(), self.root_key + '-' + operation + '.json')
        if pending(self.project_dir):
            raise ValueError('A previous operation cleanup remains unconfirmed.')
        self.libc = ctypes.CDLL(None, use_errno=True)
        if self.libc.prctl(36, 1, 0, 0, 0) != 0:
            raise OSError('Cannot enable child subreaper.')
        self.record('active')

    def record(self, state):
        with open('/proc/self/stat', 'rb') as stream:
            start = int(stream.read().rsplit(b')', 1)[1].split()[19])
        value = {'root': self.root_key, 'operation': self.operation, 'boot': boot_id(),
                 'pid': os.getpid(), 'start': start, 'state': state}
        # Readers see a complete record even if the supervisor exits while writing.
        fd, temporary = tempfile.mkstemp(dir=os.path.dirname(self.record_path))
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                json.dump(value, stream)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, self.record_path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        self.records_started = True

    def send(self, value):
        value['operationId'] = self.operation
        body = json.dumps(value, ensure_ascii=True, separators=(',', ':')).encode()
        frame = struct.pack('>I', len(body)) + body
        self.outgoing.append(frame)
        self.queued += len(frame)
        try:
            self.selector.register(1, selectors.EVENT_WRITE, 'output')
        except KeyError:
            pass

    def response(self, seq, result=None, error=None):
        self.send({'type': 'response', 'seq': seq, 'result': result, 'error': error})

    def dispatch_buffer(self, child):
        # Handling execute or inspect may enter a nested child loop while
        # complete frames from the same pipe read are still buffered.
        while len(self.incoming) >= 4:
            size = struct.unpack('>I', self.incoming[:4])[0]
            if size < 2 or size > MAX_FRAME:
                raise ValueError('Invalid control frame length.')
            if len(self.incoming) < 4 + size:
                break
            request = json.loads(self.incoming[4:4 + size])
            del self.incoming[:4 + size]
            self.handle(request, child)

    def poll_control(self, timeout=0.02, child=None):
        self.dispatch_buffer(child)
        for key, _ in self.selector.select(timeout):
            if key.data == 'output':
                try:
                    count = os.write(1, self.outgoing[0])
                    self.queued -= count
                    self.outgoing[0] = self.outgoing[0][count:]
                    if not self.outgoing[0]:
                        self.outgoing.popleft()
                    if not self.outgoing:
                        self.selector.unregister(1)
                except (BrokenPipeError, OSError):
                    self.closed = True
                    self.cancelled = True
                    try:
                        self.selector.unregister(1)
                    except KeyError:
                        pass
                    self.outgoing.clear()
                    self.queued = 0
            elif key.data == 'control':
                try:
                    data = os.read(0, 65536)
                except BlockingIOError:
                    continue
                if not data:
                    self.closed = True
                    self.cancelled = True
                    self.selector.unregister(0)
                    continue
                self.incoming.extend(data)
                self.dispatch_buffer(child)
            elif isinstance(key.data, SourceWatch):
                key.data.poll()
            elif child:
                child(key)

    def handle(self, request, child=None):
        seq = request.get('seq')
        if request.get('operationId') != self.operation or not isinstance(seq, int) or seq <= self.sequence:
            self.response(seq, error='Invalid operation or request sequence.')
            return
        self.sequence = seq
        kind = request.get('kind')
        data = request.get('data', {})
        if kind == 'cancel' or kind == 'shutdown':
            # Observe natural child termination before accepting cancellation.
            if self.active and self.active.poll() is not None and self.phase in ('run', 'test'):
                self.response(seq, {'accepted': False})
            else:
                self.cancelled = True
                self.response(seq, {'accepted': not self.finished})
            if kind == 'shutdown':
                self.shutdown_acknowledged = True
                self.closed = True
            return
        if kind == 'stdin' or kind == 'eof':
            if self.active and self.active.stdin and not self.active.stdin.closed:
                if kind == 'eof':
                    self.stdin_eof = True
                else:
                    # A bounded nonblocking queue is drained by the child loop.
                    raw = base64.b64decode(data['bytes'], validate=True)
                    if len(self.stdin_queue) + len(raw) > 1024 * 1024:
                        self.response(seq, error='Input is arriving faster than the program can read it.')
                        return
                    self.stdin_queue.extend(raw)
            self.response(seq, {})
            return
        if kind == 'revokeLaunch':
            # Only applies to the current attempt, before the first child.
            self.launch_revoked = True
            self.response(seq, {})
            return
        if kind == 'observing':
            if not isinstance(data.get('pending'), bool):
                self.cancelled = True
                self.cancel_reason = 'The pending project observation could not be verified.'
            else:
                self.observation_pending = data['pending']
                # Even a clean observation can outlast validation of the
                # workspace, CLI and output. Reuse the full preflight on retry
                # without claiming an edit or asking for unnecessary consent.
                if self.observation_pending:
                    self.launch_revoked = True
            self.response(seq, {})
            return
        if kind == 'protect':
            # Replace the complete set before resolving any old paths. A removed
            # folder may already have moved or become a dangling link.
            # Updates queued during the final rename/fsync still matter.
            # A published artifact is final, but its replacement eligibility
            # and any conflict warning await these replies.
            published = self.target is not None and self.target.published is not None
            if not self.finished or published:
                try:
                    folders = data['workspaceFolders']
                    added = data['added']
                    if not isinstance(folders, list) or not isinstance(added, list):
                        raise ValueError('Invalid protected area update.')
                    self.publication_folders = list(folders)
                    if self.target is not None:
                        self.target.protect(self.root, added, folders)
                        self.protection_pending = not published
                except Exception as error:
                    reason = 'The protected area changed or could not be verified: ' + str(error)
                    if published:
                        self.response(seq, {'warning': reason})
                        return
                    self.cancelled = True
                    self.cancel_reason = self.cancel_reason or reason
            self.response(seq, {})
            return
        if kind in ('launch', 'stage', 'publication', 'commit'):
            if kind != self.gate:
                self.response(seq, error='Unexpected operation checkpoint.')
            else:
                self.approved = data.get('allowed') is True
                if not self.approved and kind != 'launch' and data.get('error'):
                    self.cancel_reason = self.cancel_reason or data['error']
                if kind in ('stage', 'publication'):
                    self.publication_folders = data.get('workspaceFolders')
                self.gate = None
                self.response(seq, {})
            return
        if child is not None:
            self.response(seq, error='A process is already running.')
            return
        try:
            if self.finished or (self.cancelled and kind != 'execute'):
                raise ValueError(self.cancel_reason or 'This operation is no longer available.')
            if kind == 'inspect':
                if self.toolchain:
                    raise ValueError('The toolchain was already inspected.')
                self.workspace = data.get('folder', self.workspace)
                self.check_root(data.get('rootKey'))
                self.toolchain = Toolchain(data.get('cliPath', ''), data['workspaceFolders'])
                outcome = self.run_child([self.toolchain.executable, '--version'], self.project_dir, 'version', 10, 4096)
                description = self.toolchain.describe()
                expected = ('Mognitio ' + description['version'] + '\n').encode()
                if (outcome['exitCode'] != 0 or outcome['stdout'] != expected or outcome['stderr']
                        or not outcome['outputComplete'] or not outcome['captureComplete']
                        or not outcome['clean'] or outcome.get('descendants') or self.cancelled):
                    raise ValueError('The selected CLI did not return the required version response.')
                if description['version'] not in ('1.9.0', '2.0.0', '2.0.1'):
                    raise ValueError('The selected CLI version is not supported.')
                self.response(seq, description)
            elif kind == 'validate':
                self.validate(data)
                self.response(seq, {'output': self.target.describe() if self.target else None})
            elif kind == 'execute':
                if self.executed:
                    raise ValueError('The project command was already requested.')
                self.executed = True
                try:
                    self.check_cancelled()
                    result = self.execute(data)
                except OperationCancelled:
                    result = {'status': 'cancelled', 'error': self.cancel_reason, 'outputComplete': True}
                finally:
                    observed = self.finish_monitor()
                if result['status'] == 'retry' and observed:
                    paths = observed.union(result.get('changedPaths', ()))
                    result.update(inputsChanged=True, changedPaths=sorted(paths))
                # A rejected launch consumed no process or publication rights.
                self.finished = self.executed = result['status'] != 'retry'
                self.response(seq, result)
            else:
                raise ValueError('Unknown control request.')
        except Exception as exc:
            folder = getattr(exc, 'retry_folder', None)
            if kind == 'validate' and folder is not None:
                self.send({'type': 'response', 'seq': seq, 'error': str(exc), 'workspaceFolder': folder})
            else:
                self.response(seq, error=str(exc))

    def finish_monitor(self):
        monitor, self.source_events = self.source_events, None
        if monitor is None:
            return
        # A rename is final. Later observations still retire stale candidates
        # and navigation, without rewriting the result of a completed command.
        try:
            changes = monitor.poll()
            self.check_root()
            if 'mognitio.toml' in changes:
                self.check_entry(self.expected_entry)
        except (OSError, ValueError):
            # The identity checks notify the host before raising.
            pass
        finally:
            monitor.close()
        return monitor.changed

    def check_root(self, expected=None):
        try:
            st = self.root_identity
            if ((expected is not None and expected != f'{st.st_dev}:{st.st_ino}') or
                    os.path.realpath(self.workspace) != self.root or
                    not os.path.samestat(os.stat(self.workspace), st)):
                raise ValueError('The project root changed. Select the project again.')
        except (OSError, ValueError) as error:
            self.send({'type': 'invalidated', 'reason': 'root'})
            if self.source_events:
                self.cancelled = True
                self.cancel_reason = 'The project root changed. Select the project again.'
                raise OperationCancelled(self.cancel_reason) from error
            raise

    @staticmethod
    def require_input(info):
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise OSError('Unsafe project input.')

    def check_descriptor(self, name, info):
        # A source replaced or removed after open can lose its last link.
        # Reject an unsafe successor before requesting a fresh snapshot.
        if name != 'mognitio.toml' and stat.S_ISREG(info.st_mode) and info.st_nlink == 0:
            self.require_input(os.lstat(os.path.join(self.project_dir, name)))
            raise InputsChanged('The project inputs changed.', [name])
        self.require_input(info)

    @contextmanager
    def open_input(self, name):
        # Both entry validation and the subsequent byte comparison can be
        # the only witness to a missing manifest. Report it before any retry.
        try:
            filename = os.path.join(self.project_dir, name)
            fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, 'rb') as stream:
                before = os.fstat(fd)
                self.check_descriptor(name, before)
                yield stream, before
        except OSError as error:
            if name != 'mognitio.toml':
                # The source was listed in the approved snapshot. Losing it
                # during the read is the same change as losing it before it.
                if isinstance(error, FileNotFoundError):
                    raise InputsChanged('The project input set changed.', [name]) from error
                raise
            self.send({'type': 'invalidated', 'reason': 'manifest'})
            raise ManifestUnavailable('The project manifest became unavailable. Select the project again.') from error

    def check_entry(self, expected):
        if expected is None:
            return
        with self.open_input('mognitio.toml') as (stream, _):
            raw = stream.read()
            self.compare_entry(raw, expected)
            return raw

    def compare_entry(self, raw, expected):
        project = tomllib.loads(raw.decode('utf-8')).get('project')
        if not isinstance(project, dict) or any(project.get(k) != v for k, v in expected.items()):
            self.send({'type': 'invalidated', 'reason': 'entry'})
            raise ValueError('The project entry changed. Confirm the operation again.')

    def drain_updates(self, wait_for_observations=False):
        # A read may contain several updates or the start of another frame.
        # Process them in order before consulting the current workspace paths.
        while not self.cancelled:
            sequence = self.sequence
            self.poll_control(0, lambda _: None)
            if self.incoming or (wait_for_observations and self.observation_pending):
                self.poll_control(0.02, lambda _: None)
            elif self.sequence == sequence:
                break

    def check_cancelled(self):
        if self.cancelled:
            raise OperationCancelled(self.cancel_reason or 'The operation was cancelled.')

    def validate(self, data):
        self.check_root()
        if not self.toolchain:
            raise ValueError('Inspect the CLI before validation.')
        self.toolchain.folders = data['workspaceFolders']
        self.toolchain.revalidate()
        if data.get('expectedEntry'):
            self.check_entry(data['expectedEntry'])
            self.expected_entry = dict(data['expectedEntry'])
        if data.get('output'):
            output = data['output']
            # A removal queued after this request supersedes the old folder
            # list. It cannot retract a conflict already observed.
            folders = data['workspaceFolders']
            if self.target is not None:
                self.publication_folders = folders
                self.drain_updates()
                self.check_cancelled()
                folders = self.publication_folders
            # Comparing a selection must not resolve or revalidate the old
            # destination. It may no longer exist or be available for creation.
            if self.target is None or str(self.target.path) != output['path'] or self.target.previous != output.get('previous'):
                if self.target is not None and self.executed:
                    raise ValueError('The selected output changed during execution.')
                replacement = OutputTarget(output['path'], folders,
                    [os.path.join(self.project_dir, name) for name in data.get('inputs', {})], output.get('previous'))
                if self.target is not None:
                    self.target.close()
                self.target = replacement
            self.target.revalidate(folders)

    def run_child(self, argv, cwd, phase, deadline=None, capture=CAPTURE):
        if self.cancelled:
            return {'exitCode': None, 'stdout': b'', 'stderr': b'', 'outputComplete': True, 'captureComplete': True, 'clean': True}
        streams = {'stdout': bytearray(), 'stderr': bytearray()}
        complete = True
        captured = True
        started = time.monotonic()
        process = subprocess.Popen(argv, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, start_new_session=True, close_fds=True)
        self.active = process
        self.phase = phase
        self.stdin_queue = bytearray()
        self.stdin_eof = False
        if phase != 'run':
            process.stdin.close()
        else:
            os.set_blocking(process.stdin.fileno(), False)
        for name in streams:
            pipe = getattr(process, name)
            os.set_blocking(pipe.fileno(), False)
            self.selector.register(pipe, selectors.EVENT_READ, name)
        if phase in ('run', 'test', 'build'):
            self.send({'type': 'started'})
        stopping = final_drain = None
        open_streams = {'stdout', 'stderr'}
        # On a transport or selector failure, never mark the operation clean
        # unless the kernel has confirmed that every child is gone.
        self.cleanup_confirmed = False

        def reap_adopted():
            while True:
                try:
                    if os.waitpid(-1, os.WNOHANG)[0] == 0:
                        return True
                except ChildProcessError:
                    return False

        def stop_family(sig):
            # This single-threaded subreaper is the only waiter. Until poll()
            # reaps the session leader its process group ID cannot be reused.
            if process.returncode is None:
                try:
                    os.killpg(process.pid, sig)
                except ProcessLookupError:
                    pass
            # Other sessions are adopted as their parents exit. Re-enumerate
            # direct children after each reap; never infer ownership from a
            # previously seen parent PID. waitpid, not this list, proves exit.
            with open(f'/proc/self/task/{os.getpid()}/children', 'rb') as stream:
                children = stream.read().split()
            for child in children:
                try:
                    fd = os.pidfd_open(int(child))
                    try:
                        signal.pidfd_send_signal(fd, sig)
                    finally:
                        os.close(fd)
                except ProcessLookupError:
                    pass

        def read_child(key):
            nonlocal complete, captured
            name = key.data
            try:
                raw = os.read(key.fileobj.fileno(), 16384)
            except BlockingIOError:
                return
            if not raw:
                self.selector.unregister(key.fileobj)
                key.fileobj.close()
                open_streams.discard(name)
                return
            remaining = capture - len(streams[name])
            streams[name].extend(raw[:max(remaining, 0)])
            if len(raw) > remaining:
                captured = False
                if phase == 'version':
                    self.cancelled = True
            if phase in ('run', 'test', 'build'):
                self.send({'type': 'stream', 'stream': name, 'bytes': base64.b64encode(raw).decode('ascii')})
        try:
            while True:
                rc = process.poll()
                alive = rc is None or reap_adopted()
                now = time.monotonic()
                if not alive and final_drain is None:
                    final_drain = now
                expired = deadline is not None and now - started > deadline
                if alive and (self.cancelled or expired or rc is not None) and stopping is None:
                    stopping = now
                    if expired:
                        complete = False
                    if not process.stdin.closed:
                        process.stdin.close()
                if alive and stopping is not None:
                    stop_family(signal.SIGKILL if now - stopping > 0.4 else signal.SIGTERM)
                if process.stdin and not process.stdin.closed and self.stdin_queue:
                    try:
                        count = os.write(process.stdin.fileno(), self.stdin_queue[:16384])
                        del self.stdin_queue[:count]
                    except BlockingIOError:
                        pass
                    except BrokenPipeError:
                        process.stdin.close()
                if process.stdin and not process.stdin.closed and self.stdin_eof and not self.stdin_queue:
                    process.stdin.close()
                if rc is not None and not alive and not open_streams:
                    break
                if ((stopping is not None and now - stopping > 3) or
                        (final_drain is not None and now - final_drain > 3)):
                    complete = False
                    break
                # Pause stream reads when the transport is backed up; continue
                # servicing cancellation and transport writes.
                if self.queued > 256 * 1024:
                    for key in list(self.selector.get_map().values()):
                        if key.data in ('stdout', 'stderr'):
                            self.selector.unregister(key.fileobj)
                    self.poll_control(0.01, lambda _: None)
                    if self.queued < 128 * 1024:
                        for name in open_streams:
                            pipe = getattr(process, name)
                            try:
                                self.selector.register(pipe, selectors.EVENT_READ, name)
                            except KeyError:
                                pass
                else:
                    for name in open_streams:
                        pipe = getattr(process, name)
                        try:
                            self.selector.register(pipe, selectors.EVENT_READ, name)
                        except KeyError:
                            pass
                    self.poll_control(0.01, read_child)
            clean = process.poll() is not None and not alive
            self.cleanup_confirmed = clean
            return {'exitCode': process.returncode, 'stdout': bytes(streams['stdout']),
                    'stderr': bytes(streams['stderr']), 'outputComplete': complete,
                    'captureComplete': captured, 'clean': clean, 'descendants': stopping is not None and not self.cancelled}
        finally:
            self.active = None
            for pipe in (process.stdin, process.stdout, process.stderr):
                if pipe and not pipe.closed:
                    try:
                        self.selector.unregister(pipe)
                    except KeyError:
                        pass
                    pipe.close()

    def check_inputs(self, inputs, baseline=None):
        expected = set(inputs)
        changed = set()
        for _ in range(MAX_INPUT_SCANS):
            self.check_root()
            self.check_entry(self.expected_entry)
            actual = {'mognitio.toml'}
            unvisited = set()
            try:
                collect_sources(self.project_dir, actual, unvisited, self.source_events, initial=baseline is None)
                break
            except FileNotFoundError as error:
                if not error.filename:
                    raise
                # A listed child that vanished is known missing. Only the
                # remaining unexplored subtrees are still unknown.
                unvisited.discard(os.path.relpath(error.filename, self.project_dir))
                changed.update(name for name in expected ^ actual if unvisited.isdisjoint(source_parents(name)))
        else:
            raise InputScanLimit('The source tree keeps changing. Retry the command.')
        changed.update(expected ^ actual)
        if changed:
            raise InputsChanged('The project input set changed.', sorted(changed))

        def stamp(item):
            return (item.st_dev, item.st_ino, item.st_mode, item.st_nlink,
                    item.st_size, item.st_mtime_ns, item.st_ctime_ns)

        observed = {}
        for name, raw in self.source_events.draining(inputs.items()):
            if os.path.isabs(name) or '..' in name.split('/'):
                raise ValueError('Invalid input snapshot path.')
            filename = os.path.join(self.project_dir, name)
            with self.open_input(name) as (stream, before):
                content = stream.read()
                # This read can see a different entry than the earlier check.
                if name == 'mognitio.toml' and self.expected_entry and content != raw:
                    self.compare_entry(content, self.expected_entry)
                after = os.fstat(stream.fileno())
                self.check_descriptor(name, after)
                current = os.lstat(filename)
                self.require_input(current)
            # Equal final bytes cannot rule out an intervening save while
            # the compiler was reading. Reuse the metadata we already checked.
            observed[name] = stamp(current)
            if (stamp(before) != observed[name] or stamp(after) != observed[name] or content != raw
                    or (baseline is not None and observed[name] != baseline[name])):
                raise InputsChanged('The project inputs changed.', [name])
        return observed

    def checkpoint(self, kind):
        self.poll_control(0, lambda _: None)
        if self.cancelled:
            return False
        self.gate = kind
        self.approved = False
        self.send({'type': kind})
        while self.gate and not self.cancelled:
            self.poll_control(0.02, lambda _: None)
        self.poll_control(0, lambda _: None)
        return self.approved and not self.cancelled

    def settle_inputs(self, verified_manifest=None):
        # A disk lookup can outlast a revocation, and a host check can
        # outlast a rename. Before granting launch or publication, require
        # both input channels to be quiet at the same point.
        monitor = self.source_events
        while True:
            self.drain_updates(wait_for_observations=True)
            self.check_cancelled()
            monitor.poll()
            if 'mognitio.toml' in monitor.changed:
                current = self.check_entry(self.expected_entry)
                # After compilation an in-place edit restored byte for byte
                # is harmless if the final input comparison already passed.
                if verified_manifest is not None and current == verified_manifest and not monitor.manifest_replaced:
                    monitor.changed.discard('mognitio.toml')
                    monitor.poll()
            self.check_root()
            if monitor.changed or monitor.error:
                return
            if not any(key.data == 'control' or key.data is monitor for key, _ in self.selector.select(0)):
                return

    def may_write(self, verified_manifest=None):
        # Check for revocation after the filesystem checks, just before
        # creating the staging directory or renaming the completed artifact.
        while not self.cancelled:
            self.settle_inputs(verified_manifest)
            if self.source_events.changed or self.source_events.error:
                raise InputsChanged('Source tree changed.', [])
            if not self.protection_pending:
                return True
            self.protection_pending = False
            try:
                self.target.revalidate(self.publication_folders)
            except Exception as error:
                folder = getattr(error, 'retry_folder', None)
                if folder is not None:
                    # The unresolved alias may have left during the lookup.
                    self.drain_updates()
                    if folder not in self.publication_folders:
                        continue
                self.cancelled = True
                self.cancel_reason = self.cancel_reason or 'The protected area changed or could not be verified: ' + str(error)
        return False

    def execute(self, data):
        command = data['command']
        if command not in ('run', 'test', 'build'):
            raise ValueError('Invalid project command.')
        args = data.get('args', [])
        if not isinstance(args, list) or any(not isinstance(x, str) or '\0' in x for x in args):
            raise ValueError('Invalid program arguments.')
        inputs = {name: base64.b64decode(raw, validate=True) for name, raw in data['inputs'].items()}
        try:
            self.validate(data)
        except ValueError as error:
            # No child has started. Let the host decide whether the failed
            # folder is still in the workspace before allowing another attempt.
            folder = getattr(error, 'retry_folder', None)
            if folder is None:
                raise
            return {'status': 'retry', 'workspaceFolder': folder, 'error': str(error), 'outputComplete': True}
        if not data.get('expectedEntry'):
            try:
                project = tomllib.loads(inputs['mognitio.toml'].decode('utf-8'))['project']
                self.expected_entry = {key: project[key] for key in ('name', 'root_namespace')}
            except (KeyError, ValueError, UnicodeError, TypeError):
                self.expected_entry = None
        # Only a known input change can be resolved by fresh consent.
        # Lost project identity, unsafe paths and I/O errors stay failures.
        changed_paths = []
        self.launch_revoked = self.observation_pending = False
        monitor = self.source_events = SourceWatch(self.project_dir, self.libc, self.selector, self.send)
        monitor.watch(self.project_dir, True)
        if monitor.error:
            return {'status': 'cancelled', 'error': str(monitor.error), 'outputComplete': True}
        try:
            launch_stamps = self.check_inputs(inputs)
        except InputScanLimit as error:
            return {'status': 'cancelled', 'error': str(error), 'outputComplete': True}
        except InputsChanged as change:
            monitor.invalidate_links()
            changed_paths = change.paths
        generated = os.path.join(self.toolchain.private_directory, 'build-output')
        argv = [self.toolchain.executable, command, 'mognitio.toml']
        if command == 'run' and args:
            argv += ['--'] + args
        elif command == 'build':
            if not self.target:
                raise ValueError('Choose an output before building.')
            argv += ['-o', generated]
        # A launch needs agreement from both observers. Service the control
        # pipe even on mismatch so a pending cancellation takes precedence.
        approved = self.checkpoint('launch')
        self.check_cancelled()
        self.settle_inputs()
        changed_paths = sorted(set(changed_paths) | monitor.changed)
        if monitor.error:
            return {'status': 'cancelled', 'error': str(monitor.error), 'outputComplete': True}
        if not approved or self.launch_revoked or changed_paths:
            return {'status': 'retry', 'inputsChanged': bool(changed_paths), 'outputComplete': True,
                    'changedPaths': changed_paths}
        monitor.phase = 'compile'
        outcome = self.run_child(argv, self.project_dir, command)
        # Consume any outstanding compiler opens before verification starts
        # walking the tree itself. Keep monitoring actual changes until commit.
        monitor.poll()
        monitor.phase = 'verify'
        rc = outcome['exitCode']
        result = {'status': 'cancelled' if self.cancelled else 'finished', 'outputComplete': outcome['outputComplete']}
        if self.cancelled and self.cancel_reason:
            result['error'] = self.cancel_reason
        if rc is not None:
            if rc < 0:
                result['signal'] = signal.Signals(-rc).name
            else:
                result['exitCode'] = rc
        if not outcome['clean']:
            self.cleanup_confirmed = False
            result.update(status='pending', error='Descendant cleanup could not be confirmed.')
            return result
        if outcome.get('descendants'):
            result['error'] = 'The CLI left descendants; they were stopped.'
            if rc == 0:
                result['status'] = 'failed'
        eligible = rc == 1 and not outcome['stdout'] and outcome['outputComplete'] and outcome['captureComplete'] and not self.cancelled and not outcome.get('descendants')
        try:
            text = outcome['stderr'].decode('utf-8')
        except UnicodeDecodeError:
            text = ''
        eligible = eligible and bool(re.search(r'^mgn: .+:[0-9]+:[0-9]+:', text, re.M))
        if eligible:
            try:
                self.check_inputs(inputs, baseline=launch_stamps)
                if monitor.poll() or monitor.error:
                    return result
                if command == 'run':
                    duplicate = tempfile.mkdtemp(prefix='verify-', dir=self.toolchain.private_directory)
                    try:
                        for name, raw in inputs.items():
                            filename = os.path.join(duplicate, name)
                            os.makedirs(os.path.dirname(filename), exist_ok=True)
                            with open(filename, 'xb') as stream:
                                stream.write(raw)
                        check = self.run_child([self.toolchain.executable, 'build', 'mognitio.toml', '-o', os.path.join(duplicate, 'output')], duplicate, 'verification')
                        eligible = (check['exitCode'] == 1 and check['stderr'] == outcome['stderr'] and
                                    not check['stdout'] and check['outputComplete'] and check['captureComplete'] and
                                    check['clean'] and not check.get('descendants') and not self.cancelled)
                    finally:
                        shutil.rmtree(duplicate)
                # The independent build can outlive a change to the original inputs.
                if eligible and not monitor.poll() and not monitor.error:
                    result['confirmedStderr'] = text
            except InputsChanged:
                monitor.invalidate_links()
            except (OSError, ValueError, OperationCancelled):
                # Losing the project during navigation checks invalidates
                # links and history, but the CLI already returned its result.
                pass
        if not self.cleanup_confirmed:
            result.update(status='pending', error='Verification cleanup could not be confirmed.')
        if command == 'build' and rc == 0 and not self.cancelled and not outcome.get('descendants'):
            try:
                if not self.checkpoint('stage') or self.publication_folders is None:
                    result['status'] = 'cancelled'
                    if self.cancel_reason:
                        result['error'] = self.cancel_reason
                    return result
                if not self.may_write():
                    result.update(status='cancelled', error=self.cancel_reason)
                    return result
                self.target.stage(generated, self.publication_folders, self.may_write)
                while not self.cancelled and not self.target.try_lock():
                    self.poll_control(0.02, lambda _: None)
                if not self.checkpoint('publication'):
                    self.cancelled = True
                else:
                    if not self.may_write():
                        result.update(status='cancelled', error=self.cancel_reason)
                        return result
                    self.target.revalidate(self.publication_folders, self.may_write)
                    self.check_inputs(inputs, launch_stamps)
                    if not self.checkpoint('commit'):
                        self.cancelled = True
                    else:
                        artifact = self.target.publish(lambda: self.may_write(inputs['mognitio.toml']))
                        if artifact is not None:
                            result['artifact'] = artifact
                            self.send({'type': 'published', 'artifact': result['artifact']})
                if self.cancelled:
                    result['status'] = 'cancelled'
                    if self.cancel_reason:
                        result['error'] = self.cancel_reason
            except OperationCancelled:
                # The host supplies the specific reason for a local veto.
                result.update(status='cancelled', error=self.cancel_reason)
            except InputScanLimit as error:
                result.update(status='cancelled', error=str(error))
            except InputsChanged:
                monitor.invalidate_links()
                # The CLI already ran. Stop before publication without retrying
                # the command or retiring the previous, untouched artifact.
                result.update(status='cancelled', error='Project inputs changed. Output was not published. Run Build again.')
            except Exception as exc:
                if type(exc).__name__ == 'PublicationUnknown':
                    result.update(status='pending', error=f'Publication result unknown. Inspect {self.target.path} before retrying.')
                elif self.cancelled:
                    result.update(status='cancelled', error=self.cancel_reason or str(exc))
                else:
                    result.update(status='failed', error=str(exc))
        return result

    def close(self):
        if self.target:
            self.target.close()
        if self.toolchain:
            self.toolchain.close()
        if self.records_started:
            self.record('complete' if self.cleanup_confirmed else 'pending')
            if self.cleanup_confirmed and self.shutdown_acknowledged:
                os.unlink(self.record_path)
        os.close(self.root_fd)

    def run(self):
        try:
            while not self.closed:
                self.poll_control()
        finally:
            self.close()
            until = time.monotonic() + 0.5
            while self.outgoing and time.monotonic() < until:
                self.poll_control(0.01)


if __name__ == '__main__':
    try:
        if len(sys.argv) == 3 and sys.argv[1] == '--pending':
            print(json.dumps(pending(sys.argv[2])))
        else:
            Supervisor(sys.argv[1], sys.argv[2]).run()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
