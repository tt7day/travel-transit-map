"""Reproduce the bundled December 2026 timetable from frozen source inputs."""
import argparse
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "data" / "source"
SCRIPTS = ROOT / "tools" / "snapshot"
RAIL_MEMBERS = (
    "trips.txt", "stops.txt", "stop_times.txt", "calendar_dates.txt", "feed_info.txt",
    "admin/140000.json", "admin/150000.json", "admin/210000.json",
    "admin/370000.json", "admin/410000.json",
)
MAP_MEMBERS = ("nasa.jpg", "countries.json", "provinces.json")

def extract_files(archive_name, members, workspace):
    with ZipFile(SOURCE / archive_name) as archive:
        for name in members:
            archive.extract(name, workspace)

def run_snapshot_script(name, workspace, quiet=False):
    subprocess.run(
        [sys.executable, "-B", str(SCRIPTS / name), str(workspace)],
        stdout=subprocess.DEVNULL if quiet else None,
        check=True,
    )

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "data" / "dataset.json")
    parser.add_argument("--rebuild-map", action="store_true", help="Rebuild the basemap from the bundled originals")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="rail-snapshot-") as scratch:
        workspace = Path(scratch)
        extract_files("rail-inputs.zip", RAIL_MEMBERS, workspace)
        if args.rebuild_map:
            extract_files("basemap-originals.zip", MAP_MEMBERS, workspace)
            run_snapshot_script("make_map.py", workspace)
        else:
            shutil.copyfile(SOURCE / "basemap.json", workspace / "basemap.json")
        run_snapshot_script("extract.py", workspace, quiet=True)
        run_snapshot_script("group.py", workspace, quiet=True)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(workspace / "dataset.json", args.output)
    print(args.output.resolve())

if __name__ == "__main__":
    main()
