"""Build and sign on Windows with the Tizen VS Code extension's tz.exe.

package.py relies on a Unix pty, so Windows uses tz's repack mode instead:
build the unsigned widget, then re-sign it with an existing certificate profile.

Reads .local/signing-windows.json:
  {"profile": "<certificate profile name>", "package_id": "<10 chars>", "app_id": "<package_id>.<name>"}
"""
import json
import os
import re
import subprocess
import zipfile
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from font_assets import write_widget_archive  # noqa: E402
from local_config import ROOT, validate_identity  # noqa: E402

TOOLS = Path(os.environ['USERPROFILE']) / '.tizen-extension-platform/server/sdktools'
TZ = TOOLS / 'data/tools/tizen-core/tz.exe'
PROFILES = TOOLS / 'sdk-data/profile/profiles.xml'


def retarget_services(widget, package_id):
    """Give bundled services (tizen:service) the same package as the overridden app identity."""
    with zipfile.ZipFile(widget) as archive:
        entries = [(info, archive.read(info.filename)) for info in archive.infolist()]
    with zipfile.ZipFile(widget, 'w', zipfile.ZIP_DEFLATED) as archive:
        for info, data in entries:
            if info.filename == 'config.xml':
                data = re.sub(rb'(<tizen:service\b[^>]*\bid=")[A-Za-z0-9]{10}\.', b'\\g<1>' + package_id.encode() + b'.', data)
            archive.writestr(info, data)


def main():
    settings = json.loads((ROOT / '.local/signing-windows.json').read_text())
    identity = {'package_id': settings['package_id'], 'app_id': settings['app_id']}
    validate_identity(identity)
    dist = ROOT / 'dist'
    dist.mkdir(exist_ok=True)
    unsigned = dist / 'CleanFrame-unsigned.wgt'
    signed = dist / 'CleanFrame.wgt'
    if signed.exists():
        signed.unlink()
    # Public fonts only; paid Pangram binaries are never part of this build.
    write_widget_archive(unsigned, root=ROOT, include_private=False, identity=identity)
    retarget_services(unsigned, identity['package_id'])
    result = subprocess.run([str(TZ), 'pack', '-t', 'wgt', '-s', settings['profile'], '-p', str(PROFILES),
                             '-b', str(unsigned), '-o', str(signed)], capture_output=True, text=True)
    if result.returncode or not signed.exists():
        raise SystemExit('Signing failed:\n' + result.stdout[-1500:] + result.stderr[-1500:])
    print('Signed widget created: ' + str(signed))


if __name__ == '__main__':
    main()
