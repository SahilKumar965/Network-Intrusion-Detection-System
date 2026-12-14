#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
(cd frontend && VITE_DEMO=1 npm run build -- --base=/Network-Intrusion-Detection-System/)
python -m scripts.export_demo
