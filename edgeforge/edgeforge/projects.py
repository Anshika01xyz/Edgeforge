"""Uploading, unpacking and checking user projects."""
import io
import os
import shutil
import uuid
import zipfile

ENTRY_FILE = "edgeforge_test.py"
MAX_ZIP_MB = int(os.environ.get("EDGEFORGE_MAX_ZIP_MB", "100"))
MAX_ZIP_BYTES = MAX_ZIP_MB * 1024 * 1024
MAX_UNPACKED_BYTES = MAX_ZIP_BYTES * 3

TEMPLATE = '''"""EdgeForge adapter: connects EdgeForge to your project.

Put this file at the top level of your project (next to your code). EdgeForge imports it
and calls run(scenario) once for every virtual scenario it generates.

Inside run():
  1. Set up your software using the conditions in `scenario`.
  2. Run it and observe what happens.
  3. Return a dict saying whether it failed and why.

Scenario keys (values are already within range):
  visibility        float 0 to 1    1 = clear, 0 = blind
  network_delay_ms  float 0 to 800  extra delay on messages, in milliseconds
  packet_loss       float 0 to 0.5  fraction of messages that never arrive
  sensor_failure    "none", "lidar", "camera" or "radar"
  gps_loss          True or False
  ped_speed         float 0 to 3    (example domain input: pedestrian speed, m/s)
  ped_distance      float 20 to 90  (example domain input: distance ahead, m)
  ego_speed         float 5 to 30   (example domain input: own speed, m/s)
  cpu_load          float 0 to 1    load on the processor
  input_noise       float 0 to 1    corruption of sensor input
  seed              int             use it to make your randomness repeatable

Return a dict:
  failed   (required) True if the software behaved wrongly in this scenario
  cause    (recommended) short label such as "track_lost", used to group failures
  error    (optional) message shown with the failure
  details  (optional) any extra data you want to see in the Replay tab

If run() raises an exception, EdgeForge records it as a failure with cause "exception".
"""


def run(scenario):
    # TODO: replace this with a call into your own code, for example:
    #   from my_package.controller import decide
    #   outcome = decide(scenario)
    #   return {"failed": not outcome.safe, "cause": outcome.reason}
    return {"failed": False}
'''


def _safe_extract(zf, dest):
    dest_real = os.path.realpath(dest)
    total = 0
    for info in zf.infolist():
        total += info.file_size
        if total > MAX_UNPACKED_BYTES:
            raise ValueError("the project is too large once unpacked. Use \"Link a folder\" instead of a zip.")
        target = os.path.realpath(os.path.join(dest, info.filename))
        if target != dest_real and not target.startswith(dest_real + os.sep):
            raise ValueError(f"unsafe path inside the zip file: {info.filename}")
    zf.extractall(dest)


def _find_entry(src):
    if os.path.isfile(os.path.join(src, ENTRY_FILE)):
        return src
    for name in sorted(os.listdir(src)):
        sub = os.path.join(src, name)
        if os.path.isdir(sub) and os.path.isfile(os.path.join(sub, ENTRY_FILE)):
            return sub
    return None


def unpack(file_storage, projects_root):
    """Save an uploaded zip under projects_root and return (folder, project_dir)."""
    data = file_storage.read(MAX_ZIP_BYTES + 1)
    if len(data) > MAX_ZIP_BYTES:
        raise ValueError(f"the zip file is larger than {MAX_ZIP_MB} MB. Use \"Link a folder\" instead.")
    if not zipfile.is_zipfile(io.BytesIO(data)):
        raise ValueError("please upload a .zip file")
    folder = os.path.join(projects_root, uuid.uuid4().hex)
    src = os.path.join(folder, "src")
    os.makedirs(src)
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            _safe_extract(zf, src)
        entry = _find_entry(src)
        if not entry:
            raise ValueError(f"{ENTRY_FILE} was not found in the zip. Put it at the top level of your "
                             "project (download the template from the Projects tab).")
    except Exception:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    return folder, entry


TEMPLATE_MARKER = "TODO: replace this with a call into your own code"
TEMPLATE_WARNING = ("This project's edgeforge_test.py is still the unedited template, which always reports "
                    "\"passed\". These results say nothing about your code until you fill in run().")


def adapter_is_template(entry_dir):
    try:
        with open(os.path.join(entry_dir, ENTRY_FILE), encoding="utf-8", errors="replace") as fh:
            return TEMPLATE_MARKER in fh.read()
    except OSError:
        return False


def link(path):
    """Use a project folder where it already is (no copy, no size limit).

    Returns ("", project_dir). The empty folder means EdgeForge never deletes it."""
    path = os.path.expanduser((path or "").strip().strip('"').strip("'"))
    if not path:
        raise ValueError("enter the path of your project folder")
    if not os.path.isdir(path):
        raise ValueError(f"folder not found: {path}")
    entry = _find_entry(os.path.abspath(path))
    if not entry:
        raise ValueError(f"{ENTRY_FILE} was not found in that folder. Put it at the top level of your "
                         "project (download the template from the Projects tab).")
    return "", entry


def remove_folder(folder):
    if folder:
        shutil.rmtree(folder, ignore_errors=True)
