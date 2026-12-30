"""Verified private toolchains and descriptor-based Linux artifact publication."""
from __future__ import annotations

import ctypes
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import tempfile


_SOURCES = {
    "bin/mgn": "packaging/native/mgn", "bin/mognitio-lsp": "packaging/native/mognitio-lsp",
    "ASMJIT-LICENSE.txt": "packaging/native/ASMJIT-LICENSE.txt",
    "host-lock.json": "packaging/native-host-lock.json", "NOTICES.txt": "packaging/native/NOTICES.txt",
    "catalog/catalog-inputs.json": "compiler/mgnc/catalog-inputs.json",
    "catalog/catalog.mgn": "compiler/mgnc/src/Catalog/catalog.mgn",
}
for _group, _modules in {
    "selfhost": ("analysis", "client", "command", "entry", "language_server", "payload", "publication", "resident", "testplan"),
    "runner": ("events", "suite", "supervisor"),
    "lsp": ("budget", "framing", "projection", "server", "snapshot", "worker_exec"),
}.items():
    for _module in _modules:
        _name = f"tools/{_group}/{_module}.py"
        _SOURCES[_name] = _name


class ArtifactsError(ValueError):
    """A required filesystem or distribution condition could not be verified."""


class WorkspaceResolutionError(ArtifactsError):
    """Only a failed lookup can become irrelevant after folder removal."""

    def __init__(self, folder, cause):
        super().__init__(f"Cannot resolve workspace folder {folder}: {cause}")
        self.retry_folder = folder


class PublicationUnknown(ArtifactsError):
    """The final rename occurred but its visible result could not be confirmed."""


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()


def _id_key(info):
    return info.st_dev, info.st_ino


def _id(info):
    return {"dev": str(info.st_dev), "ino": str(info.st_ino)}


def _stamp(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _absolute(path):
    if not isinstance(path, str) or not path or "\0" in path or not os.path.isabs(path):
        raise ArtifactsError("An absolute filesystem path is required")
    path.encode("utf-8", "strict")
    return Path(path)


def _resolved(path):
    """Resolve existing ancestors, rejecting dangling links and inaccessible paths."""
    path = Path(path)
    missing = []
    while True:
        try:
            path.lstat()
            break
        except FileNotFoundError:
            missing.append(path.name)
            if path.parent == path:
                raise ArtifactsError("Cannot resolve the filesystem root")
            path = path.parent
    try:
        resolved = path.resolve(strict=True)
    except (OSError, RuntimeError) as error:
        raise ArtifactsError("Cannot resolve a filesystem path") from error
    return resolved.joinpath(*reversed(missing))


def _inside(path, root):
    return path == root or root in path.parents


def _protected_output(folder):
    failure = ArtifactsError("Output is inside a protected workspace input area")
    failure.workspace_folder = folder
    return failure


def _workspace_path(folder, path):
    try:
        return _resolved(path)
    except (ArtifactsError, OSError, RuntimeError) as error:
        raise WorkspaceResolutionError(folder, error) from error


def _workspace_contains(path, folders):
    resolved = _resolved(path)
    path = Path(path)
    return any(_inside(path, _absolute(folder)) or
               _inside(resolved, _workspace_path(folder, _absolute(folder))) for folder in folders)


def _trace(path):
    """Resolve components in kernel order, retaining every followed selector."""
    spelling = str(path)
    _absolute(spelling)
    result = []
    pending = spelling.split("/")[1:]
    current = Path("/")
    links = 0
    while pending:
        part = pending.pop(0)
        if part in ("", "."):
            continue
        current = current.parent if part == ".." else current / part
        info = current.lstat()
        target = os.readlink(current) if stat.S_ISLNK(info.st_mode) else None
        result.append((str(current), (_id(info), info.st_mode) if stat.S_ISDIR(info.st_mode)
                       else _stamp(info), target))
        if target is not None:
            links += 1
            if links > 40:
                raise ArtifactsError("Too many executable path links")
            # Expanding before interpreting '..' is essential: a preceding link
            # can select a different parent than the lexical path would suggest.
            current = Path("/") if target.startswith("/") else current.parent
            pending = target.split("/") + pending
        elif pending and not stat.S_ISDIR(info.st_mode):
            raise NotADirectoryError("An executable path component is not a directory")
    return current, result


def _read_file(path):
    path = _absolute(str(path))
    directory = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        for part in path.parts[1:-1]:
            next_directory = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                                     dir_fd=directory)
            os.close(directory)
            directory = next_directory
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=directory)
    finally:
        os.close(directory)
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode):
            raise ArtifactsError("Expected a regular file")
        chunks = []
        while chunk := os.read(fd, 1024 * 1024):
            chunks.append(chunk)
        if _stamp(before) != _stamp(os.fstat(fd)) or _stamp(before) != _stamp(os.lstat(path)):
            raise ArtifactsError("File changed while being read")
        return b"".join(chunks), before
    finally:
        os.close(fd)


def _payload(root, copy_to=None):
    """Check the closed native distribution without importing distribution code."""
    root_stamp = _stamp(root.lstat())
    manifest_raw, manifest_info = _read_file(root / "payload.json")
    if stat.S_IMODE(manifest_info.st_mode) != 0o644:
        raise ArtifactsError("Invalid payload manifest mode")
    try:
        manifest = json.loads(manifest_raw)
        files = manifest["files"]
        identity = manifest["identity"]
        inputs = identity["inputs"]
        version = identity["version"]
        build = identity["build"]
        if (manifest.get("schema") != 2 or identity.get("schema") != 2 or
                inputs["format"] != 2 or inputs["target"] != "linux-amd64" or
                not isinstance(files, dict) or not re.fullmatch("[0-9a-f]{64}", build) or
                hashlib.sha256(_canonical(inputs)).hexdigest() != build or
                identity["components"] != dict.fromkeys(
                    ("compiler", "frontend", "stdlib", "runner", "lsp", "cli"), build)):
            raise ArtifactsError("Invalid native distribution identity")
        if version not in ("1.9.0", "2.0.0", "2.0.1"):
            raise ArtifactsError("Unsupported Mognitio version: " + str(version))
        if version in ("2.0.0", "2.0.1") and (inputs.get("mode") != "release" or
                inputs.get("dirty") is not False or inputs.get("baseVersion") != version):
            raise ArtifactsError("Invalid formal release identity")
        sources = _SOURCES.copy()
        if version != "1.9.0":
            sources.update({"LICENSE": "LICENSE", "tools/selfhost/mcp_server.py": "tools/selfhost/mcp_server.py",
                            "tools/selfhost/mcp_query.py": "tools/selfhost/mcp_query.py"})
        required = set(sources) | {"runtime/compiler", "identity.json", "inventory.json",
                                   "tools/selfhost/_application.abi3.so"}
        if set(files) != required:
            raise ArtifactsError("Unknown or incomplete native distribution file set")
        directories = set()
        for name, item in files.items():
            member = Path(name)
            if (not member.parts or member.is_absolute() or ".." in member.parts or
                    str(member) != name or name == "payload.json" or
                    not isinstance(item, dict) or set(item) != {"size", "sha256", "mode"}):
                raise ArtifactsError("Invalid payload member")
            directories.update(str(p) for p in member.parents if p != Path("."))
        actual = set()
        directory_stamps = {}
        for directory, names, filenames in os.walk(root, followlinks=False):
            for name in names + filenames:
                path = Path(directory) / name
                relative = path.relative_to(root).as_posix()
                info = path.lstat()
                actual.add(relative)
                if relative in directories:
                    if not stat.S_ISDIR(info.st_mode):
                        raise ArtifactsError("Payload directory is not a directory")
                    directory_stamps[relative] = _stamp(info)
                elif not stat.S_ISREG(info.st_mode):
                    raise ArtifactsError("Payload links and special files are not allowed")
        if actual != set(files) | directories | {"payload.json"}:
            raise ArtifactsError("Distribution file closure mismatch")
        documents = {}
        stamps = {"payload.json": _stamp(manifest_info)}
        if copy_to is not None:
            for directory in sorted(directories, key=lambda p: (p.count("/"), p)):
                (copy_to / directory).mkdir(mode=0o700)
        for name, expected in files.items():
            raw, info = _read_file(root / name)
            observed = {"size": len(raw), "mode": stat.S_IMODE(info.st_mode),
                        "sha256": hashlib.sha256(raw).hexdigest()}
            if observed != expected:
                raise ArtifactsError("Distribution component changed: " + name)
            if expected["mode"] != (0o755 if name in ("bin/mgn", "bin/mognitio-lsp", "runtime/compiler") else 0o644):
                raise ArtifactsError("Invalid distribution component mode")
            stamps[name] = _stamp(info)
            if name in ("identity.json", "inventory.json", "host-lock.json"):
                documents[name] = json.loads(raw)
            if copy_to is not None:
                destination = copy_to / name
                with destination.open("xb") as stream:
                    stream.write(raw)
                destination.chmod(expected["mode"])
        if documents["identity.json"] != identity:
            raise ArtifactsError("Payload identity does not match its manifest")
        if hashlib.sha256(_canonical(documents["inventory.json"])).hexdigest() != inputs["source"]:
            raise ArtifactsError("Source inventory does not match the build identity")
        inventory = {row["path"]: row for row in documents["inventory.json"]}
        if len(inventory) != len(documents["inventory.json"]):
            raise ArtifactsError("Duplicate source inventory member")
        for name, source in sources.items():
            expected = files[name]
            row = inventory[source]
            if expected["sha256"] != row["sha256"] or expected["size"] != row["bytes"]:
                raise ArtifactsError("Payload helper belongs to another build")
        host = documents["host-lock.json"]
        if (files["tools/selfhost/_application.abi3.so"]["sha256"] != host["adapterSha256"] or
                files["ASMJIT-LICENSE.txt"]["sha256"] != host["asmjit"]["noticeSha256"]):
            raise ArtifactsError("Native adapter identity mismatch")
        if version in ("2.0.0", "2.0.1"):
            for name in ("LICENSE", "NOTICES.txt", "ASMJIT-LICENSE.txt"):
                if not _read_file(root / name)[0].strip():
                    raise ArtifactsError("Missing formal release notice")
        for name, stamp in stamps.items():
            if _stamp((root / name).lstat()) != stamp:
                raise ArtifactsError("Distribution changed during verification")
        for name, stamp in directory_stamps.items():
            if _stamp((root / name).lstat()) != stamp:
                raise ArtifactsError("Distribution directory changed during verification")
        final_paths = {str((Path(directory) / name).relative_to(root))
                       for directory, dirs, names in os.walk(root, followlinks=False)
                       for name in dirs + names}
        if final_paths != actual or _stamp(root.lstat()) != root_stamp:
            raise ArtifactsError("Distribution closure changed during verification")
        if copy_to is not None:
            (copy_to / "payload.json").write_bytes(manifest_raw)
            (copy_to / "payload.json").chmod(0o644)
        return identity, manifest_raw, stamps, directory_stamps
    except (KeyError, TypeError, json.JSONDecodeError, UnicodeError) as error:
        raise ArtifactsError("Invalid native distribution metadata") from error


class Toolchain:
    def __init__(self, cli_path, workspace_folders, private_parent=None, path_env=None):
        self.private_directory = None
        self.source_directory_fd = None
        self.source_entry_fd = None
        self.folders = list(workspace_folders)
        self.configured = cli_path
        self.path_env = os.environ.get("PATH", "") if path_env is None else path_env
        self._selection = self._select()
        self.selected, self.distribution, self.trace = self._selection
        self.private_directory = tempfile.mkdtemp(prefix="mognitio-command-", dir=private_parent)
        os.chmod(self.private_directory, 0o700)
        try:
            self.source_directory_fd = os.open(self.distribution, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            self.source_entry_fd = os.open(self.distribution / "bin/mgn", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
            if not stat.S_ISREG(os.fstat(self.source_entry_fd).st_mode):
                raise ArtifactsError("The selected CLI must be a regular file")
            copy = Path(self.private_directory) / "toolchain"
            copy.mkdir(mode=0o700)
            self.identity, self.manifest, self.stamps, self.directories = _payload(self.distribution, copy)
            if _payload(copy)[0] != self.identity:
                raise ArtifactsError("Private distribution verification failed")
            self.executable = str(copy / "bin/mgn")
            if not os.access(self.executable, os.X_OK, effective_ids=True):
                raise ArtifactsError("The private distribution is not executable")
            self.revalidate()
        except BaseException:
            self.close()
            raise

    def _select(self):
        explicit = self.configured != ""
        if explicit:
            _absolute(self.configured)
        candidates = [self.configured] if explicit else [
            os.path.join(directory, "mgn") for directory in self.path_env.split(os.pathsep)
            if directory and os.path.isabs(directory)]
        for candidate in candidates:
            if not explicit and not os.path.lexists(candidate):
                continue
            try:
                actual, trace = _trace(candidate)
                if not explicit and _workspace_contains(candidate, self.folders):
                    continue
                raw, info = _read_file(actual)
                if not os.access(actual, os.X_OK, effective_ids=True):
                    raise ArtifactsError("The configured CLI is not executable")
                # Only the installer's exact single-exec forwarding grammar is accepted.
                if raw.startswith(b"#!/bin/sh\nexec "):
                    try:
                        lines = raw.decode("utf-8").splitlines()
                        if len(lines) != 2 or lines[0] != "#!/bin/sh":
                            raise ArtifactsError("Specify the distribution's bin/mgn directly")
                        words = shlex.split(lines[1], comments=False)
                        if len(words) != 3 or words[0] != "exec" or words[2] != "$@":
                            raise ArtifactsError("Specify the distribution's bin/mgn directly")
                        transfer = words[1]
                    except (ValueError, UnicodeError) as error:
                        raise ArtifactsError("Unknown CLI forwarding script") from error
                    if raw != ("#!/bin/sh\nexec " + shlex.quote(transfer) + ' "$@"\n').encode():
                        raise ArtifactsError("Unknown CLI forwarding format; specify bin/mgn directly")
                    actual, forward_trace = _trace(transfer)
                    trace += forward_trace
                if actual.name != "mgn" or actual.parent.name != "bin":
                    raise ArtifactsError("Specify the official distribution's bin/mgn")
                root = actual.parent.parent
                if not explicit and (_workspace_contains(actual, self.folders) or
                                     _workspace_contains(root, self.folders)):
                    continue
                return candidate, root, trace
            except (OSError, RuntimeError) as error:
                raise ArtifactsError("Cannot inspect the selected CLI; specify an installed bin/mgn") from error
        raise ArtifactsError("No eligible executable mgn was found on PATH")

    def describe(self):
        return {"selected": self.selected, "distribution": str(self.distribution),
                "version": self.identity["version"], "build": self.identity["build"],
                "identity": self.identity}

    def revalidate(self):
        if (_id(os.fstat(self.source_directory_fd)) != _id(self.distribution.stat()) or
                _id(os.fstat(self.source_entry_fd)) != _id((self.distribution / "bin/mgn").stat()) or
                self._select() != self._selection):
            raise ArtifactsError("The selected CLI distribution changed; confirm it again")
        identity, manifest, stamps, directories = _payload(self.distribution)
        if (identity, manifest, stamps, directories) != (self.identity, self.manifest, self.stamps, self.directories):
            raise ArtifactsError("The selected CLI distribution changed; confirm it again")

    def close(self):
        for attribute in ("source_entry_fd", "source_directory_fd"):
            fd = getattr(self, attribute, None)
            if fd is not None:
                os.close(fd)
                setattr(self, attribute, None)
        if self.private_directory is not None:
            shutil.rmtree(self.private_directory)
            self.private_directory = None


def _digest_fd(fd):
    os.lseek(fd, 0, os.SEEK_SET)
    digest = hashlib.sha256()
    while chunk := os.read(fd, 1024 * 1024):
        digest.update(chunk)
    return digest.hexdigest()


def _file_identity(fd, path, parent):
    before = os.fstat(fd)
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
        raise ArtifactsError("Output must be a regular file with exactly one link")
    digest = _digest_fd(fd)
    after = os.fstat(fd)
    if _stamp(before) != _stamp(after):
        raise ArtifactsError("Output changed while being inspected")
    return dict(path=str(path), parent=parent, **_id(after), size=after.st_size,
                mode=stat.S_IMODE(after.st_mode), sha256=digest)


def _mount(fd):
    with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as stream:
        for line in stream:
            if line.startswith("mnt_id:"):
                return int(line.split(":", 1)[1])
    raise ArtifactsError("Cannot determine the publication mount")


def _runtime_directory():
    return Path("/run/user") / str(os.geteuid())


def _captured_key(snapshot, field):
    key = snapshot.get(field)
    if key is None:
        return None
    if not isinstance(key, str) or not re.fullmatch(r"[0-9]+:[0-9]+", key):
        raise ArtifactsError(f"Invalid captured workspace identity: {field}")
    return tuple(map(int, key.split(":")))


class OutputTarget:
    def __init__(self, path, workspace_folders, input_paths=None, previous=None):
        self.path = _absolute(path)
        if self.path.name in ("", ".", "..") or self.path == Path("/"):
            raise ArtifactsError("Choose an output file name")
        self.folders = list(workspace_folders)
        self.inputs = list(input_paths or [])
        self.previous = previous
        self.published = None
        self.parent_fd = self.stage_fd = self.stage_directory_fd = self.lock_fd = self.artifact_fd = None
        self.stage_name = None
        try:
            self.parent_real = self.path.parent.resolve(strict=True)
            self.parent_fd = os.open(self.parent_real, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            self.parent = _id(os.fstat(self.parent_fd))
            self.parent_mount = _mount(self.parent_fd)
            self.revalidate()
        except (OSError, RuntimeError) as error:
            self.close()
            raise ArtifactsError("Cannot open the output parent directory") from error
        except BaseException:
            self.close()
            raise

    def _existing(self):
        try:
            fd = os.open(self.path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                         dir_fd=self.parent_fd)
        except FileNotFoundError:
            return None
        except OSError as error:
            raise ArtifactsError("Output links and special files are not allowed") from error
        try:
            return _file_identity(fd, self.path, self.parent)
        finally:
            os.close(fd)

    def revalidate(self, workspace_folders=None, refresh=None):
        if workspace_folders is not None:
            self.folders = list(workspace_folders)
            # A removal may already be queued when this list arrives. Apply
            # it before looking up any alias, never after a positive conflict.
            if refresh and not refresh():
                raise ArtifactsError("Output validation was cancelled")
        while True:
            try:
                return self._check_destination(self.folders)
            except WorkspaceResolutionError as error:
                # A positive conflict or a changed artifact ends this check.
                # Only the removal of the unresolved folder allows a retry.
                if not refresh or not refresh() or error.retry_folder in self.folders:
                    raise

    def _check_destination(self, folders, captured=()):
        try:
            resolved = self.path.parent.resolve(strict=True)
            if (resolved != self.parent_real or _id(resolved.stat()) != self.parent or
                    _id(os.fstat(self.parent_fd)) != self.parent or _mount(self.parent_fd) != self.parent_mount):
                raise ArtifactsError("Output parent changed; select the destination again")
            output_real = self.parent_real / self.path.name
            # Record the first component below each ancestor. A directory
            # observed as a workspace root protects only its input areas.
            ancestors = {}
            child = output_real
            for directory in output_real.parents:
                ancestors[_id_key(directory.stat())] = child.name
                child = directory
            for folder in folders:
                root = _absolute(folder)
                source = root / "src"
                if source.exists() and _id_key(source.stat()) in ancestors:
                    raise _protected_output(folder)
                for protected in (source, root / "mognitio.toml"):
                    if _inside(self.path, protected) or _inside(output_real, _workspace_path(folder, protected)):
                        raise _protected_output(folder)
            existing = self._existing()
            expected = self.published or self.previous
            if expected is None:
                if existing is not None:
                    raise ArtifactsError("Output already exists; choose a new name")
            elif existing != expected:
                raise ArtifactsError("The previously published output changed")
            output_keys = {(int(item["dev"]), int(item["ino"]))
                           for item in (self.previous, self.published) if item is not None}
            for folder, root, source, manifest, root_key, source_key, manifest_key in captured:
                protected = (folder / "src", folder / "mognitio.toml",
                             root / "src", root / "mognitio.toml", source, manifest)
                if (source_key in ancestors or manifest_key in output_keys or
                        ancestors.get(root_key) in ("src", "mognitio.toml") or
                        any(_inside(output, area) for output in (self.path, output_real) for area in protected)):
                    raise _protected_output(str(folder))
            if existing is not None:
                for path in self.inputs:
                    if _id(os.stat(path)) == {"dev": existing["dev"], "ino": existing["ino"]}:
                        raise ArtifactsError("Output aliases a project input")
            return existing
        except (OSError, RuntimeError) as error:
            raise ArtifactsError("Cannot verify the output destination") from error

    def describe(self):
        return {"path": str(self.path), "parent": self.parent, "existing": self.revalidate()}

    def protect(self, project, added, folders):
        self.folders = list(folders)
        if not added:
            return
        # Observations outlive removal from the live set. Consume host-captured
        # paths and identities without resolving an alias that may have changed.
        captured = []
        selected = _resolved(Path(project) / "src")
        selected_key = _id_key(selected.stat()) if selected.exists() else None
        for snapshot in added:
            if not isinstance(snapshot, dict):
                raise ArtifactsError("Invalid captured workspace folder")
            try:
                folder, root, source, manifest = (
                    _absolute(snapshot[key]) for key in ("folder", "root", "source", "manifest"))
                root_key = _captured_key(snapshot, "rootKey")
                source_key = _captured_key(snapshot, "sourceKey")
                manifest_key = _captured_key(snapshot, "manifestKey")
            except (KeyError, TypeError) as error:
                raise ArtifactsError("Invalid captured workspace folder") from error
            captured.append((folder, root, source, manifest, root_key, source_key, manifest_key))
            # Own sources also protect the destination. Only omit the self
            # comparison, never another workspace alias of the same root.
            if snapshot.get("selected") is True:
                if root != Path(project):
                    raise ArtifactsError("The selected project changed")
                continue
            if (source_key is not None and source_key == selected_key or any(
                    _inside(selected, area) or _inside(area, selected)
                    for area in (folder / "src", root / "src", source))):
                raise ArtifactsError(f"Source root {selected} overlaps {source} in workspace folder {folder}")
        self._check_destination([], captured)

    def stage(self, generated_path, workspace_folders=None, may_stage=None):
        if workspace_folders is not None:
            self.folders = list(workspace_folders)
        if self.stage_fd is not None:
            raise ArtifactsError("An artifact has already been staged")
        source_fd = os.open(generated_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        try:
            before = os.fstat(source_fd)
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or not before.st_mode & 0o111:
                raise ArtifactsError("Compiler output must be one executable regular file")
            if may_stage is not None and not may_stage():
                return
            # The callback can apply a fresher complete protection set.
            self.revalidate(refresh=may_stage)
            if may_stage is not None and not may_stage():
                return
            self.stage_name = ".mognitio-build-" + os.urandom(16).hex()
            os.mkdir(self.stage_name, mode=0o700, dir_fd=self.parent_fd)
            self.stage_directory_fd = os.open(self.stage_name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                                              dir_fd=self.parent_fd)
            self.stage_fd = os.open("artifact", os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC,
                                    0o600, dir_fd=self.stage_directory_fd)
            while chunk := os.read(source_fd, 1024 * 1024):
                view = memoryview(chunk)
                while view:
                    written = os.write(self.stage_fd, view)
                    if written <= 0:
                        raise ArtifactsError("Artifact copy made no progress")
                    view = view[written:]
            os.fchmod(self.stage_fd, stat.S_IMODE(before.st_mode))
            os.fsync(self.stage_fd)
            if (_stamp(before) != _stamp(os.fstat(source_fd)) or
                    os.fstat(self.stage_fd).st_size != before.st_size or
                    _digest_fd(source_fd) != _digest_fd(self.stage_fd)):
                raise ArtifactsError("Compiler output changed while being copied")
            # Reopen after a checked close to surface delayed write errors.
            os.close(self.stage_fd)
            self.stage_fd = None
            self.stage_fd = os.open("artifact", os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC,
                                    dir_fd=self.stage_directory_fd)
            self._check_executable()
            self.staged_identity = _file_identity(self.stage_fd, self.path, self.parent)
        finally:
            os.close(source_fd)

    def try_lock(self):
        if self.lock_fd is not None:
            return True
        runtime = _runtime_directory()
        info = runtime.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
            raise ArtifactsError("A private local user runtime directory is required for publication")
        directory = runtime / "mognitio-vscode-publication"
        try:
            directory.mkdir(mode=0o700)
        except FileExistsError:
            pass
        info = directory.lstat()
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or
                stat.S_IMODE(info.st_mode) != 0o700):
            raise ArtifactsError("Publication lock directory is not private")
        directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            if _id(os.fstat(directory_fd)) != _id(info):
                raise ArtifactsError("Publication lock directory changed")
            key = hashlib.sha256((self.parent["dev"] + ":" + self.parent["ino"]).encode("ascii")).hexdigest()
            fd = os.open(key + ".lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600,
                         dir_fd=directory_fd)
        finally:
            os.close(directory_fd)
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1 or
                    info.st_size != 0 or stat.S_IMODE(info.st_mode) != 0o600):
                raise ArtifactsError("Invalid publication lock file")
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(fd)
                return False
            self.lock_fd = fd
            return True
        except BaseException:
            os.close(fd)
            raise

    def _check_executable(self):
        if (_mount(self.stage_fd) != self.parent_mount or
                os.fstat(self.stage_fd).st_dev != os.fstat(self.parent_fd).st_dev):
            raise ArtifactsError("Artifact and destination must be on the same mount")
        if (os.fstatvfs(self.parent_fd).f_flag & os.ST_NOEXEC or
                os.fstatvfs(self.stage_fd).f_flag & os.ST_NOEXEC or
                not os.access(f"/proc/self/fd/{self.stage_fd}", os.X_OK, effective_ids=True)):
            raise ArtifactsError("The destination cannot execute the completed artifact; choose another directory")

    def publish(self, may_rename=None):
        if self.lock_fd is None or self.stage_fd is None:
            raise ArtifactsError("A staged artifact and the publication lock are required")
        if may_rename is not None and not may_rename():
            return None
        self.revalidate(refresh=may_rename)
        self._check_executable()
        if (_file_identity(self.stage_fd, self.path, self.parent) != self.staged_identity or
                _mount(self.stage_fd) != self.parent_mount or
                _id(os.stat("artifact", dir_fd=self.stage_directory_fd, follow_symlinks=False)) !=
                _id(os.fstat(self.stage_fd))):
            raise ArtifactsError("Staged artifact changed before publication")
        if self.previous is None:
            libc = ctypes.CDLL(None, use_errno=True)
            try:
                rename = libc.renameat2
            except AttributeError as error:
                raise ArtifactsError("This system cannot publish without replacing existing files") from error
            rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
            rename.restype = ctypes.c_int
            if may_rename is not None and not may_rename():
                return None
            if rename(self.stage_directory_fd, b"artifact", self.parent_fd, os.fsencode(self.path.name), 1):
                code = ctypes.get_errno()
                raise ArtifactsError("Atomic publication failed: " + os.strerror(code))
        else:
            if may_rename is not None and not may_rename():
                return None
            os.rename("artifact", self.path.name, src_dir_fd=self.stage_directory_fd, dst_dir_fd=self.parent_fd)
        try:
            os.fsync(self.parent_fd)
            self.artifact_fd = os.open(self.path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=self.parent_fd)
            result = _file_identity(self.artifact_fd, self.path, self.parent)
            if result != self.staged_identity:
                raise PublicationUnknown("Output changed after publication; inspect the destination")
            if self.path.parent.resolve(strict=True) != self.parent_real or _id(self.path.stat()) != _id(os.fstat(self.artifact_fd)):
                raise PublicationUnknown("Publication path changed; inspect the destination")
            self.published = result
            return result
        except (OSError, ArtifactsError) as error:
            raise PublicationUnknown("Publication occurred but its result is unknown; inspect the destination") from error

    def close(self):
        for attribute in ("artifact_fd", "stage_fd"):
            fd = getattr(self, attribute, None)
            if fd is not None:
                os.close(fd)
                setattr(self, attribute, None)
        if self.stage_directory_fd is not None:
            try:
                os.unlink("artifact", dir_fd=self.stage_directory_fd)
            except FileNotFoundError:
                pass
            os.close(self.stage_directory_fd)
            self.stage_directory_fd = None
        if self.stage_name is not None and self.parent_fd is not None:
            os.rmdir(self.stage_name, dir_fd=self.parent_fd)
            self.stage_name = None
        for attribute in ("lock_fd", "parent_fd"):
            fd = getattr(self, attribute, None)
            if fd is not None:
                os.close(fd)
                setattr(self, attribute, None)
