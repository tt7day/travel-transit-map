"""Build the offline HTML from the checked-in UI and snapshot."""
import argparse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT = ROOT / "dist" / "shijiazhuang-rail.html"

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    template = (ROOT / "src" / "app.html").read_text(encoding="utf-8")
    sources = {
        "STYLE": ROOT / "src" / "app.css",
        "DATA": ROOT / "data" / "dataset.json",
        "SCRIPT": ROOT / "src" / "app.js",
    }
    for name, path in sources.items():
        token = f"/*{name}*/"
        if template.count(token) != 1:
            raise ValueError(f"Expected one placeholder {token}")
        template = template.replace(token, path.read_text(encoding="utf-8"))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(template, encoding="utf-8")
    print(args.output.resolve())

if __name__ == "__main__":
    main()
