"""Flat, deterministic inventory. Never delegate extraction to tar/extractall."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import sys
import tarfile


def require(condition):
    if not condition:
        raise ValueError('unsafe or inconsistent release')


def digest(stream):
    return hashlib.file_digest(stream, 'sha256').hexdigest()


def inventory(root):
    result = {}
    for path in sorted(root.rglob('*')):
        name = path.relative_to(root).as_posix()
        if path.is_symlink():
            target = os.readlink(path)
            require(not os.path.isabs(target) and path.resolve(strict=True).is_relative_to(root.resolve()))
            result[name] = ['link', target]
        elif not path.is_dir():
            require(path.is_file())
            with path.open('rb') as stream:
                result[name] = ['file', digest(stream), bool(path.stat().st_mode & 0o111)]
    return result


def check(archive, expected):
    seen = set()
    for entry in archive:
        name = entry.name
        path = Path(name)
        require(not path.is_absolute() and name == path.as_posix() and '..' not in path.parts
                and name not in seen and name in expected and name != '.')
        require(not any(str(p) in expected for p in path.parents))
        seen.add(name)
        if entry.issym():
            link = entry.linkname
            norm = os.path.normpath(path.parent / link)
            require(not os.path.isabs(link) and '..' not in PurePosixPath(norm).parts)
            record = ['link', link]
        else:
            require(entry.isfile() and not entry.sparse)
            with archive.extractfile(entry) as stream:
                record = ['file', digest(stream), bool(entry.mode & 0o111)]
        require(record == expected[name])
    require(seen == expected.keys())


def run(action, root, bundle, lock):
    index = bundle / 'files.json'
    tar = bundle / 'release.tar'
    if action == 'pack':
        files = inventory(root)
        index.write_text(json.dumps(files, sort_keys=True, separators=(',', ':')))
        with tarfile.open(tar, 'x', dereference=False) as archive:
            for name in files:
                # npm native packages may hardlink identical binaries. Ship independent bytes.
                archive.inodes.clear()
                archive.add(root / name, name, recursive=False)
        return
    expected = json.loads(index.read_text())
    require(expected['package-lock.json'][1] == lock)
    for name in ['bin/node', 'bin/hilbert-hq-relay', 'bin/hilbert-vault-forward', 'bin/hilbert-vault-receive',
                 'private/bin/sb-mcp.mjs', 'private/lib/fts-readonly/peercred.node', '.output/server/index.mjs',
                 'packages/iva-core/bin/eve.js', 'scripts/telegram-poll.mjs']:
        require(expected[name][0] == 'file')
    require(any(name.startswith('node_modules/') for name in expected))
    if action == 'install':
        with tarfile.open(tar, 'r:') as archive:
            check(archive, expected)  # Complete pass, before the first filesystem write.
            for entry in archive:
                path = root / entry.name
                path.parent.mkdir(parents=True, exist_ok=True)
                if entry.issym():
                    path.symlink_to(entry.linkname)
                else:
                    with archive.extractfile(entry) as stream, path.open('xb') as out:
                        shutil.copyfileobj(stream, out, 256 * 1024)
                    path.chmod(0o500 if entry.mode & 0o111 else 0o400)
    require(inventory(root) == expected)


if __name__ == '__main__':
    action, root, bundle, lock = sys.argv[1:]
    require(action in ('pack', 'install', 'check'))
    run(action, Path(root), Path(bundle), lock)
