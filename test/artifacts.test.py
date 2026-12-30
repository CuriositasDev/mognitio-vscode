"""Filesystem races and distribution pinning checks for project commands."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shlex
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SPEC = importlib.util.spec_from_file_location("artifacts", Path(__file__).parents[1] / "runtime/artifacts.py")
a = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(a)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def distribution(root, version="2.0.1"):
    sources = a._SOURCES.copy()
    if version != "1.9.0":
        sources.update({"LICENSE": "LICENSE", "tools/selfhost/mcp_server.py": "tools/selfhost/mcp_server.py",
                        "tools/selfhost/mcp_query.py": "tools/selfhost/mcp_query.py"})
    raw = {name: (b"#!/bin/sh\nexit 0\n" if name == "bin/mgn" else b"component\n") for name in sources}
    raw["runtime/compiler"] = b"native compiler fixture"
    raw["tools/selfhost/_application.abi3.so"] = b"native host fixture"
    raw["host-lock.json"] = a._canonical({"adapterSha256": sha(raw["tools/selfhost/_application.abi3.so"]),
                                       "asmjit": {"noticeSha256": sha(raw["ASMJIT-LICENSE.txt"])}})
    inventory = [{"path": source, "sha256": sha(raw[name]), "bytes": len(raw[name])}
                 for name, source in sources.items()]
    raw["inventory.json"] = a._canonical(inventory)
    inputs = {"format": 2, "target": "linux-amd64", "source": sha(raw["inventory.json"]),
              "mode": "release", "dirty": False, "baseVersion": version}
    build = sha(a._canonical(inputs))
    identity = {"schema": 2, "version": version, "build": build, "inputs": inputs,
                "components": dict.fromkeys(("compiler", "frontend", "stdlib", "runner", "lsp", "cli"), build)}
    raw["identity.json"] = a._canonical(identity)
    files = {}
    for name, data in raw.items():
        mode = 0o755 if name in ("bin/mgn", "bin/mognitio-lsp", "runtime/compiler") else 0o644
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        path.chmod(mode)
        files[name] = {"size": len(data), "sha256": sha(data), "mode": mode}
    (root / "payload.json").write_bytes(a._canonical({"schema": 2, "identity": identity, "files": files}))
    (root / "payload.json").chmod(0o644)
    return root / "bin/mgn"


class ArtifactsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="mognitio-artifacts-test-")
        self.root = Path(self.tmp.name)
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        (self.workspace / "src").mkdir()
        (self.workspace / "mognitio.toml").write_text("[project]\nname='app'\n")
        self.generated = self.root / "generated"
        self.generated.write_bytes(b"#!/bin/sh\nexit 0\n")
        self.generated.chmod(0o755)
        runtime = self.root / "runtime"
        runtime.mkdir(mode=0o700)
        self.runtime_patch = mock.patch.object(a, "_runtime_directory", return_value=runtime)
        self.runtime_patch.start()
        self.targets = []
        self.toolchains = []

    def tearDown(self):
        for target in self.targets:
            target.close()
        for toolchain in self.toolchains:
            toolchain.close()
        self.runtime_patch.stop()
        self.tmp.cleanup()

    def target(self, path=None, **kwargs):
        target = a.OutputTarget(str(path or self.root / "output"), [str(self.workspace)], **kwargs)
        self.targets.append(target)
        return target

    def toolchain(self, path, folders=None, **kwargs):
        toolchain = a.Toolchain(str(path), folders or [], private_parent=str(self.root), **kwargs)
        self.toolchains.append(toolchain)
        return toolchain

    def publish(self, target):
        target.stage(str(self.generated))
        self.assertTrue(target.try_lock())
        return target.publish()

    def test_new_publication_and_json_identity(self):
        target = self.target()
        result = self.publish(target)
        self.assertEqual((self.root / "output").read_bytes(), self.generated.read_bytes())
        self.assertEqual(result["sha256"], sha(self.generated.read_bytes()))
        self.assertIsInstance(result["dev"], str)
        self.assertIsInstance(result["ino"], str)
        self.assertIsInstance(result["parent"]["ino"], str)
        self.assertEqual(result["mode"], 0o755)
        self.assertGreaterEqual(target.artifact_fd, 0)
        json.dumps(result)

    def test_all_workspace_input_areas_are_protected(self):
        second = self.root / "second"
        second.mkdir()
        for name in ("src", "src/future.txt", "mognitio.toml"):
            with self.subTest(name=name), self.assertRaises(a.ArtifactsError):
                a.OutputTarget(str(second / name), [str(self.workspace), str(second)])

    def test_parent_symlink_into_protected_area(self):
        alias = self.root / "alias"
        alias.symlink_to(self.workspace / "src", target_is_directory=True)
        with self.assertRaises(a.ArtifactsError):
            self.target(alias / "future.txt")

    def test_dangling_output_link_is_not_a_new_name(self):
        (self.root / "output").symlink_to("missing")
        with self.assertRaises(a.ArtifactsError):
            self.target()

    def test_hardlinked_existing_output_is_rejected(self):
        os.link(self.generated, self.root / "output")
        with self.assertRaises(a.ArtifactsError):
            self.target(previous={})

    def test_special_output_is_rejected_without_blocking(self):
        os.mkfifo(self.root / "output")
        with self.assertRaises(a.ArtifactsError):
            self.target()

    def test_new_name_race_preserves_competing_file(self):
        target = self.target()
        target.stage(str(self.generated))
        self.assertTrue(target.try_lock())
        original = a.OutputTarget.revalidate
        def competing_write(instance, *args, **kwargs):
            result = original(instance, *args, **kwargs)
            instance.path.write_bytes(b"competing output")
            return result
        with mock.patch.object(a.OutputTarget, "revalidate", competing_write):
            with self.assertRaises(a.ArtifactsError):
                target.publish()
        self.assertEqual(target.path.read_bytes(), b"competing output")

    def test_replacement_requires_exact_previous_identity(self):
        first = self.target()
        previous = self.publish(first)
        first.close()
        second = self.target(previous=previous)
        self.generated.write_bytes(b"new artifact")
        self.generated.chmod(0o755)
        result = self.publish(second)
        self.assertNotEqual(result["ino"], previous["ino"])
        self.assertEqual(second.path.read_bytes(), b"new artifact")

    def test_replacement_rejects_same_bytes_new_inode(self):
        first = self.target()
        previous = self.publish(first)
        first.close()
        replacement = self.root / "replacement"
        replacement.write_bytes(self.generated.read_bytes())
        replacement.chmod(0o755)
        replacement.replace(first.path)
        with self.assertRaises(a.ArtifactsError):
            self.target(previous=previous)

    def test_parent_replacement_is_rejected(self):
        parent = self.root / "destination"
        parent.mkdir()
        target = self.target(parent / "output")
        parent.rename(self.root / "old-destination")
        parent.mkdir()
        with self.assertRaises(a.ArtifactsError):
            target.revalidate()

    def test_protection_set_can_be_refreshed(self):
        target = self.target()
        with self.assertRaises(a.ArtifactsError):
            future_workspace = self.root / "added"
            future_workspace.mkdir()
            (future_workspace / "src").symlink_to(self.root, target_is_directory=True)
            target.revalidate([str(self.workspace), str(future_workspace)])

    def test_confirmed_conflict_cannot_be_erased_by_a_refresh(self):
        for protected in ("src/output", "mognitio.toml"):
            for replace in (False, True):
                with self.subTest(protected=protected, replace=replace):
                    case = self.root / (protected.replace("/", "-") + str(replace))
                    independent = case / "independent"
                    (independent / "src").mkdir(parents=True)
                    project = case / "project"
                    (project / "src").mkdir(parents=True)
                    alias = case / "alias"
                    alias.symlink_to(independent, target_is_directory=True)
                    output = project / protected
                    first = self.target(output)
                    if replace:
                        previous = self.publish(first)
                        first.close()
                        target = self.target(output, previous=previous)
                    else:
                        target = first
                    folders = [str(self.workspace), str(alias)]
                    target.revalidate(folders)
                    alias.unlink()
                    alias.symlink_to(project, target_is_directory=True)

                    with self.assertRaises(a.ArtifactsError) as conflict:
                        target.revalidate(folders)
                    self.assertEqual(getattr(conflict.exception, "workspace_folder", None), str(alias))
                    # Simulate a removal queued only after the conflict was seen.
                    def refresh():
                        if checked.called:
                            target.protect(str(self.workspace), [], [str(self.workspace)])
                        return True

                    with mock.patch.object(target, "_check_destination", wraps=target._check_destination) as checked:
                        with self.assertRaisesRegex(a.ArtifactsError, "protected workspace"):
                            target.revalidate(folders, refresh)
                        checked.assert_called_once()
                    if replace:
                        self.assertEqual(output.read_bytes(), self.generated.read_bytes())
                    else:
                        self.assertFalse(output.exists())

                    # An independent validation with a new approval can succeed.
                    target.revalidate([str(self.workspace)])
                    self.publish(target)
                    self.assertEqual(output.read_bytes(), self.generated.read_bytes())

    def test_removed_unresolved_alias_allows_a_refresh(self):
        alias = self.root / "alias"
        alias.symlink_to(self.root / "absent", target_is_directory=True)
        target = self.target()

        def remove():
            if checked.called:
                target.protect(str(self.workspace), [], [str(self.workspace)])
            return True

        with mock.patch.object(target, "_check_destination", wraps=target._check_destination) as checked:
            target.revalidate([str(self.workspace), str(alias)], remove)
            self.assertEqual(checked.call_count, 2)
        self.assertEqual(target.folders, [str(self.workspace)])

    def test_removed_dangling_folder_is_dropped_before_protection_check(self):
        independent = self.root / "independent"
        (independent / "src").mkdir(parents=True)
        alias = self.root / "alias"
        alias.symlink_to(independent, target_is_directory=True)
        target = self.target()
        target.revalidate([str(self.workspace), str(alias)])
        independent.rename(self.root / "moved")
        target.protect(str(self.workspace), [], [str(self.workspace)])
        self.assertEqual(target.folders, [str(self.workspace)])
        self.publish(target)
        self.assertTrue(target.path.exists())

    def test_stage_drains_fresh_protection_before_resolving_removed_folder(self):
        independent = self.root / "independent"
        (independent / "src").mkdir(parents=True)
        alias = self.root / "alias"
        alias.symlink_to(independent, target_is_directory=True)
        target = self.target()
        stale = [str(self.workspace), str(alias)]
        target.revalidate(stale)
        independent.rename(self.root / "moved")

        def refresh():
            target.protect(str(self.workspace), [], [str(self.workspace)])
            return True

        target.stage(str(self.generated), stale, refresh)
        self.assertIsNotNone(target.stage_fd)

    def test_publish_drains_fresh_protection_before_resolving_removed_folder(self):
        independent = self.root / "independent"
        (independent / "src").mkdir(parents=True)
        alias = self.root / "alias"
        alias.symlink_to(independent, target_is_directory=True)
        target = self.target()
        target.stage(str(self.generated), [str(self.workspace), str(alias)])
        self.assertTrue(target.try_lock())
        independent.rename(self.root / "moved")

        def refresh():
            target.protect(str(self.workspace), [], [str(self.workspace)])
            return True

        self.assertIsNotNone(target.publish(refresh))
        self.assertTrue(target.path.exists())

    def test_captured_protected_addition_survives_alias_retarget(self):
        project = self.root / "project"
        (project / "src").mkdir(parents=True)
        independent = self.root / "independent"
        (independent / "src").mkdir(parents=True)
        alias = self.root / "alias"
        alias.symlink_to(project, target_is_directory=True)
        source_info = (project / "src").stat()
        snapshot = {"folder": str(alias), "root": str(project), "source": str(project / "src"),
                    "sourceKey": f"{source_info.st_dev}:{source_info.st_ino}",
                    "manifest": str(project / "mognitio.toml")}
        targets = [self.target(project / name) for name in ("src/output", "mognitio.toml")]
        alias.unlink()
        alias.symlink_to(independent, target_is_directory=True)
        for target in targets:
            with self.subTest(path=target.path), mock.patch.object(
                    a, "_workspace_path", side_effect=AssertionError("Captured alias was resolved")):
                with self.assertRaises(a.ArtifactsError):
                    target.protect(str(self.workspace), [snapshot], [str(self.workspace)])
            self.assertFalse(target.path.exists())

    def test_captured_independent_addition_does_not_follow_retargeted_alias(self):
        project = self.root / "project"
        (project / "src").mkdir(parents=True)
        independent = self.root / "independent"
        (independent / "src").mkdir(parents=True)
        alias = self.root / "alias"
        alias.symlink_to(independent, target_is_directory=True)
        source_info = (independent / "src").stat()
        snapshot = {"folder": str(alias), "root": str(independent), "source": str(independent / "src"),
                    "sourceKey": f"{source_info.st_dev}:{source_info.st_ino}",
                    "manifest": str(independent / "mognitio.toml")}
        targets = [self.target(project / name) for name in ("src/output", "mognitio.toml")]
        alias.unlink()
        alias.symlink_to(project, target_is_directory=True)
        for target in targets:
            with self.subTest(path=target.path), mock.patch.object(
                    a, "_workspace_path", side_effect=AssertionError("Captured alias was resolved")):
                target.protect(str(self.workspace), [snapshot], [str(self.workspace)])
            self.publish(target)
            self.assertEqual(target.path.read_bytes(), self.generated.read_bytes())

    def test_captured_removed_dangling_alias_is_not_reread(self):
        independent = self.root / "independent"
        independent.mkdir()
        alias = self.root / "alias"
        alias.symlink_to(independent, target_is_directory=True)
        snapshot = {"folder": str(alias), "root": str(independent), "source": str(independent / "src"),
                    "manifest": str(independent / "mognitio.toml")}
        target = self.target()
        independent.rename(self.root / "moved")
        with mock.patch.object(a, "_workspace_path", side_effect=AssertionError("Captured alias was resolved")):
            target.protect(str(self.workspace), [snapshot], [str(self.workspace)])
        self.publish(target)
        self.assertTrue(target.path.exists())

    def test_captured_source_identity_protects_renamed_directory(self):
        project = self.root / "project"
        source = project / "src"
        source.mkdir(parents=True)
        source_info = source.stat()
        snapshot = {"folder": str(project), "root": str(project), "source": str(source),
                    "sourceKey": f"{source_info.st_dev}:{source_info.st_ino}",
                    "manifest": str(project / "mognitio.toml")}
        moved = self.root / "moved-source"
        source.rename(moved)
        target = self.target(moved / "output")
        with self.assertRaises(a.ArtifactsError):
            target.protect(str(self.workspace), [snapshot], [str(self.workspace)])
        self.assertFalse(target.path.exists())

    def test_captured_root_protects_only_its_input_names_after_a_move(self):
        root = self.root / "second"
        root.mkdir()
        info = root.stat()
        snapshot = {"folder": str(root), "root": str(root), "source": str(root / "src"),
                    "manifest": str(root / "mognitio.toml"), "rootKey": f"{info.st_dev}:{info.st_ino}"}
        moved = root.rename(self.root / "moved")
        (moved / "src/nested").mkdir(parents=True)
        for name in ("mognitio.toml", "src/nested/app"):
            with self.subTest(name=name), self.assertRaisesRegex(a.ArtifactsError, "protected workspace"):
                self.target(moved / name).protect(str(self.workspace), [snapshot], [str(self.workspace)])
        self.target(moved / "app").protect(str(self.workspace), [snapshot], [str(self.workspace)])

    def test_captured_manifest_identity_on_either_side_of_replacement(self):
        root = self.root / "second"
        root.mkdir()
        snapshot = {"folder": str(root), "root": str(root), "source": str(root / "src"),
                    "manifest": str(root / "mognitio.toml")}
        first = self.target()
        previous = self.publish(first)
        first.close()
        target = self.target(previous=previous)
        published = self.publish(target)
        self.assertNotEqual(previous["ino"], published["ino"])
        target.protect(str(self.workspace), [snapshot], [str(self.workspace)])
        for artifact in (previous, published):
            snapshot["manifestKey"] = artifact["dev"] + ":" + artifact["ino"]
            with self.subTest(artifact=artifact), self.assertRaisesRegex(a.ArtifactsError, "protected workspace"):
                target.protect(str(self.workspace), [snapshot], [str(self.workspace)])
        self.assertEqual(target.path.stat().st_ino, int(published["ino"]))

    def test_malformed_captured_identities_are_rejected(self):
        root = self.root / "second"
        snapshot = {"folder": str(root), "root": str(root), "source": str(root / "src"),
                    "manifest": str(root / "mognitio.toml")}
        for key in ("rootKey", "sourceKey", "manifestKey"):
            for value in (42, "1:2:3", "1:", "1:-2"):
                with self.subTest(key=key, value=value), self.assertRaisesRegex(a.ArtifactsError, "identity"):
                    self.target().protect(str(self.workspace), [dict(snapshot, **{key: value})], [str(self.workspace)])

    def test_captured_addition_preserves_lexical_protection(self):
        independent = self.root / "independent"
        (independent / "src").mkdir(parents=True)
        project = self.root / "project"
        (project / "src").mkdir(parents=True)
        alias = self.root / "alias"
        alias.symlink_to(independent, target_is_directory=True)
        snapshot = {"folder": str(alias), "root": str(independent), "source": str(independent / "src"),
                    "manifest": str(independent / "mognitio.toml")}
        alias.unlink()
        alias.symlink_to(project, target_is_directory=True)
        target = self.target(alias / "src/output")
        with self.assertRaises(a.ArtifactsError):
            target.protect(str(self.workspace), [snapshot], [str(self.workspace)])

    def test_selected_source_snapshot_protects_moved_output_without_self_overlap(self):
        parent = self.root / "build"
        parent.mkdir()
        target = self.target(parent / "app")
        source = self.workspace / "src"
        snapshot = {"folder": str(self.workspace), "root": str(self.workspace), "source": str(source),
                    "manifest": str(self.workspace / "mognitio.toml"), "selected": True}
        target.protect(str(self.workspace), [snapshot], [str(self.workspace)])
        info = parent.stat()
        snapshot["sourceKey"] = f"{info.st_dev}:{info.st_ino}"
        with self.assertRaisesRegex(a.ArtifactsError, "protected workspace"):
            target.protect(str(self.workspace), [snapshot], [str(self.workspace)])

    def test_only_selected_folder_skips_its_own_source_comparison(self):
        alias = self.root / "alias"
        alias.symlink_to(self.workspace, target_is_directory=True)
        snapshot = {"folder": str(alias), "root": str(self.workspace), "source": str(self.workspace / "src"),
                    "manifest": str(self.workspace / "mognitio.toml"), "selected": False}
        target = self.target()
        with self.assertRaisesRegex(a.ArtifactsError, "overlaps"):
            target.protect(str(self.workspace), [snapshot], [str(self.workspace), str(alias)])
        with self.assertRaisesRegex(a.ArtifactsError, "selected project changed"):
            target.protect(str(self.workspace), [dict(snapshot, selected=True, root=str(self.root))], [str(alias)])

    def test_captured_addition_preserves_source_overlap_check(self):
        nested = self.workspace / "src/nested"
        nested.mkdir()
        alias = self.root / "alias"
        alias.symlink_to(self.workspace, target_is_directory=True)
        snapshot = {"folder": str(alias), "root": str(self.workspace), "source": str(nested),
                    "manifest": str(self.workspace / "mognitio.toml")}
        alias.unlink()
        alias.symlink_to(self.root, target_is_directory=True)
        with self.assertRaisesRegex(a.ArtifactsError, "overlaps"):
            self.target().protect(str(self.workspace), [snapshot], [str(self.workspace)])

    def test_captured_addition_rejects_incomplete_snapshot(self):
        target = self.target()
        for snapshot in (str(self.workspace), {}, {"folder": str(self.workspace), "root": str(self.workspace),
                "source": str(self.workspace / "src"), "manifest": str(self.workspace / "mognitio.toml"),
                "sourceKey": "invalid"}):
            with self.subTest(snapshot=snapshot), self.assertRaises(a.ArtifactsError):
                target.protect(str(self.workspace), [snapshot], [str(self.workspace)])

    def test_staging_rejects_nonexecutable_file(self):
        self.generated.chmod(0o644)
        with self.assertRaises(a.ArtifactsError):
            self.target().stage(str(self.generated))

    def test_staging_rejects_noexec_destination(self):
        target = self.target()
        with mock.patch.object(a.os, "fstatvfs", return_value=type("Vfs", (), {"f_flag": os.ST_NOEXEC})()):
            with self.assertRaises(a.ArtifactsError):
                target.stage(str(self.generated))
        self.assertFalse(target.path.exists())

    def test_staging_rejects_distinct_mount_identity(self):
        target = self.target()
        with mock.patch.object(a, "_mount", return_value=target.parent_mount + 1):
            with self.assertRaises(a.ArtifactsError):
                target.stage(str(self.generated))
        self.assertFalse(target.path.exists())

    def test_lock_serializes_all_names_in_same_parent(self):
        first = self.target(self.root / "first")
        second = self.target(self.root / "second")
        self.assertTrue(first.try_lock())
        self.assertFalse(second.try_lock())
        first.close()
        self.assertTrue(second.try_lock())

    def test_lock_is_shared_across_independent_processes(self):
        first = self.target(self.root / "first")
        self.assertTrue(first.try_lock())
        reader, writer = os.pipe()
        child = os.fork()
        if child == 0:
            os.close(reader)
            os.close(first.lock_fd)
            try:
                target = a.OutputTarget(str(self.root / "second"), [str(self.workspace)])
                os.write(writer, b"locked" if target.try_lock() else b"blocked")
                target.close()
            finally:
                os.close(writer)
                os._exit(0)
        os.close(writer)
        try:
            self.assertEqual(os.read(reader, 32), b"blocked")
        finally:
            os.close(reader)
            _, status = os.waitpid(child, 0)
        self.assertEqual(status, 0)

    def test_lock_file_is_retained_for_successors(self):
        first = self.target(self.root / "first")
        self.assertTrue(first.try_lock())
        lock_files = list((self.root / "runtime/mognitio-vscode-publication").iterdir())
        self.assertEqual(len(lock_files), 1)
        inode = lock_files[0].stat().st_ino
        first.close()
        second = self.target(self.root / "second")
        self.assertTrue(second.try_lock())
        self.assertEqual(lock_files[0].stat().st_ino, inode)
        self.assertEqual(lock_files[0].read_bytes(), b"")
        self.assertFalse(os.get_inheritable(second.lock_fd))

    def test_noexec_change_before_publication_is_rejected(self):
        target = self.target()
        target.stage(str(self.generated))
        self.assertTrue(target.try_lock())
        with mock.patch.object(a.os, "fstatvfs", return_value=type("Vfs", (), {"f_flag": os.ST_NOEXEC})()):
            with self.assertRaises(a.ArtifactsError):
                target.publish()
        self.assertFalse(target.path.exists())

    def test_unsupported_noreplace_never_falls_back_to_overwrite(self):
        target = self.target()
        target.stage(str(self.generated))
        self.assertTrue(target.try_lock())
        with mock.patch.object(a.ctypes, "CDLL", return_value=object()):
            with self.assertRaises(a.ArtifactsError):
                target.publish()
        self.assertFalse(target.path.exists())

    def test_publish_requires_lock_and_rejects_modified_stage(self):
        target = self.target()
        target.stage(str(self.generated))
        with self.assertRaises(a.ArtifactsError):
            target.publish()
        self.assertTrue(target.try_lock())
        os.chmod("artifact", 0o700, dir_fd=target.stage_directory_fd)
        with self.assertRaises(a.ArtifactsError):
            target.publish()
        self.assertFalse(target.path.exists())

    def test_postrename_failure_is_unknown(self):
        target = self.target()
        target.stage(str(self.generated))
        self.assertTrue(target.try_lock())
        with mock.patch.object(a.os, "fsync", side_effect=OSError("fsync failed")):
            with self.assertRaises(a.PublicationUnknown):
                target.publish()
        self.assertTrue(target.path.exists())

    def test_pins_supported_distribution_versions(self):
        for version in ("1.9.0", "2.0.0", "2.0.1"):
            with self.subTest(version=version):
                path = distribution(self.root / version, version)
                toolchain = self.toolchain(path)
                self.assertEqual(toolchain.describe()["version"], version)
                self.assertNotEqual(str(path), toolchain.executable)
                self.assertEqual(stat.S_IMODE(Path(toolchain.private_directory).stat().st_mode), 0o700)
                toolchain.revalidate()

    def test_official_forwarder_with_quoted_absolute_path(self):
        path = distribution(self.root / "distribution with ' quote")
        forwarder = self.root / "mgn"
        forwarder.write_text("#!/bin/sh\nexec " + shlex.quote(str(path)) + ' "$@"\n')
        forwarder.chmod(0o755)
        toolchain = self.toolchain(forwarder)
        self.assertEqual(toolchain.distribution, path.parent.parent)

    def dotdot_layout(self):
        outer = self.root / "outer"
        lexical = distribution(outer / "package", "1.9.0")
        selected = distribution(self.root / "selected/package", "2.0.1")
        (selected.parent.parent.parent / "deep").mkdir()
        (outer / "hop").symlink_to(selected.parent.parent.parent / "deep", target_is_directory=True)
        return outer, lexical, selected

    def test_explicit_cli_resolves_dotdot_after_directory_link(self):
        outer, lexical, selected = self.dotdot_layout()
        spelling = str(outer / "hop/../package/bin/mgn")
        toolchain = self.toolchain(spelling)
        self.assertEqual(toolchain.distribution, selected.parent.parent)
        self.assertEqual(toolchain.describe()["version"], "2.0.1")
        (outer / "hop").unlink()
        (outer / "deep").mkdir()
        (outer / "hop").symlink_to(outer / "deep", target_is_directory=True)
        with self.assertRaises(a.ArtifactsError):
            toolchain.revalidate()

    def test_link_target_resolves_dotdot_after_nested_link(self):
        outer, _lexical, selected = self.dotdot_layout()
        entry = outer / "entry"
        entry.symlink_to("hop/../package/bin/mgn")
        toolchain = self.toolchain(entry)
        self.assertEqual(toolchain.distribution, selected.parent.parent)

    def test_forwarder_resolves_dotdot_in_absolute_transfer(self):
        outer, _lexical, selected = self.dotdot_layout()
        entry = self.root / "forwarder"
        transfer = str(outer / "hop/../package/bin/mgn")
        entry.write_text("#!/bin/sh\nexec " + shlex.quote(transfer) + ' "$@"\n')
        entry.chmod(0o755)
        toolchain = self.toolchain(entry)
        self.assertEqual(toolchain.distribution, selected.parent.parent)

    def test_path_directory_resolves_dotdot_before_cli_selection(self):
        outer, _lexical, selected = self.dotdot_layout()
        toolchain = self.toolchain("", path_env=str(outer / "hop/../package/bin"))
        self.assertEqual(toolchain.distribution, selected.parent.parent)

    def test_path_dotdot_cannot_hide_workspace_distribution(self):
        outer, _lexical, selected = self.dotdot_layout()
        eligible = distribution(self.root / "eligible")
        toolchain = self.toolchain("", folders=[str(selected.parent.parent)],
                                   path_env=str(outer / "hop/../package/bin") + ":" + str(eligible.parent))
        self.assertEqual(toolchain.distribution, eligible.parent.parent)

    def test_workspace_dotdot_is_resolved_in_os_order(self):
        outer, _lexical, selected = self.dotdot_layout()
        eligible = distribution(self.root / "eligible")
        workspace_spelling = str(outer / "hop/../package")
        toolchain = self.toolchain("", folders=[workspace_spelling],
                                   path_env=str(selected.parent) + ":" + str(eligible.parent))
        self.assertEqual(toolchain.distribution, eligible.parent.parent)

    def test_cli_trailing_directory_components_cannot_select_a_file(self):
        path = distribution(self.root / "installed")
        for suffix in ("/.", "/..", "/"):
            with self.subTest(suffix=suffix), self.assertRaises(a.ArtifactsError):
                self.toolchain(str(path) + suffix)

    def test_intermediate_regular_file_cannot_be_cancelled_by_dotdot(self):
        path = distribution(self.root / "installed")
        ordinary = self.root / "ordinary"
        ordinary.write_bytes(b"not a directory")
        spelling = str(ordinary) + "/../installed/bin/mgn"
        with self.assertRaises(a.ArtifactsError):
            self.toolchain(spelling)

    def test_selected_entry_changed_to_fifo_fails_without_blocking(self):
        path = distribution(self.root / "installed")
        module_path = str(Path(__file__).parents[1] / "runtime/artifacts.py")
        script = """import os,runpy,sys
m = runpy.run_path(sys.argv[1])
original = os.open
changed = False
def replaced(path, flags, *args, **kwargs):
 global changed
 if not changed and os.fspath(path) == sys.argv[2]:
  changed = True
  os.unlink(path)
  os.mkfifo(path, 0o755)
 return original(path, flags, *args, **kwargs)
os.open = replaced
try:
 m['Toolchain'](sys.argv[2], [], private_parent=sys.argv[3])
except (m['ArtifactsError'], OSError):
 sys.exit(0)
sys.exit(1)
"""
        result = subprocess.run([sys.executable, "-B", "-c", script, module_path, str(path), str(self.root)],
                                capture_output=True, timeout=2)
        self.assertEqual(result.returncode, 0, result.stderr.decode())

    def test_fifo_cli_and_metadata_fail_without_waiting_for_writer(self):
        fifo = self.root / "fifo"
        os.mkfifo(fifo, 0o755)
        module_path = str(Path(__file__).parents[1] / "runtime/artifacts.py")
        script = """import runpy,sys
m = runpy.run_path(sys.argv[1])
try:
 if sys.argv[3] == 'cli':
  m['Toolchain'](sys.argv[2], [])
 else:
  m['_read_file'](sys.argv[2])
except (m['ArtifactsError'], OSError):
 sys.exit(0)
sys.exit(1)
"""
        for kind in ("cli", "metadata"):
            with self.subTest(kind=kind):
                result = subprocess.run([sys.executable, "-B", "-c", script, module_path, str(fifo), kind],
                                        capture_output=True, timeout=2)
                self.assertEqual(result.returncode, 0, result.stderr.decode())

    def test_unknown_forwarding_is_rejected_without_execution(self):
        marker = self.root / "executed"
        forwarder = self.root / "mgn"
        forwarder.write_text(f"#!/bin/sh\ntouch {marker}\nexec /some/bin/mgn \"$@\"\n")
        forwarder.chmod(0o755)
        with self.assertRaises(a.ArtifactsError):
            self.toolchain(forwarder)
        self.assertFalse(marker.exists())

    def test_path_skips_empty_relative_and_workspace_entries(self):
        forbidden = distribution(self.workspace / "tools")
        eligible = distribution(self.root / "installed")
        toolchain = self.toolchain("", folders=[str(self.workspace)],
                                   path_env=":".join(("", ".", str(forbidden.parent), str(eligible.parent))))
        self.assertEqual(toolchain.selected, str(eligible))

    def test_path_forwarding_into_workspace_is_skipped(self):
        forbidden = distribution(self.workspace / "installed")
        outside = self.root / "outside"
        outside.mkdir()
        forwarder = outside / "mgn"
        forwarder.write_text("#!/bin/sh\nexec " + shlex.quote(str(forbidden)) + ' "$@"\n')
        forwarder.chmod(0o755)
        eligible = distribution(self.root / "eligible")
        toolchain = self.toolchain("", folders=[str(self.workspace)],
                                   path_env=str(outside) + ":" + str(eligible.parent))
        self.assertEqual(toolchain.selected, str(eligible))

    def test_explicit_failure_never_falls_back_to_path(self):
        eligible = distribution(self.root / "installed")
        with self.assertRaises(a.ArtifactsError):
            self.toolchain(self.root / "missing", path_env=str(eligible.parent))

    def test_payload_change_invalidates_selection_but_copy_is_preserved(self):
        path = distribution(self.root / "installed")
        toolchain = self.toolchain(path)
        path.write_bytes(b"changed")
        with self.assertRaises(a.ArtifactsError):
            toolchain.revalidate()
        self.assertNotEqual(Path(toolchain.executable).read_bytes(), path.read_bytes())

    def test_current_selector_change_invalidates_original_generation(self):
        old = distribution(self.root / "old")
        new = distribution(self.root / "new")
        selector = self.root / "current"
        selector.symlink_to(old.parent.parent, target_is_directory=True)
        toolchain = self.toolchain(selector / "bin/mgn")
        selector.unlink()
        selector.symlink_to(new.parent.parent, target_is_directory=True)
        with self.assertRaises(a.ArtifactsError):
            toolchain.revalidate()

    def test_payload_rejects_symlink_unknown_and_corrupt_members(self):
        for kind in ("symlink", "unknown", "corrupt"):
            with self.subTest(kind=kind):
                path = distribution(self.root / kind)
                root = path.parent.parent
                if kind == "symlink":
                    path.unlink()
                    path.symlink_to(self.generated)
                elif kind == "unknown":
                    (root / "unexpected").write_bytes(b"extra")
                else:
                    (root / "catalog/catalog.mgn").write_bytes(b"corrupted")
                with self.assertRaises(a.ArtifactsError):
                    self.toolchain(path)


if __name__ == "__main__":
    unittest.main()
