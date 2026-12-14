"""Run after the Vite demo build. Only load the project's trusted model."""
import gzip
import json
import shutil
from pathlib import Path

import joblib
import numpy as np

root = Path(__file__).resolve().parents[1]
out = root / "frontend/dist"
artifacts = root / "ml/artifacts"
bundle = joblib.load(artifacts / "model.joblib")
pipeline = bundle["pipeline"]
info = json.loads((artifacts / "metrics.json").read_text())
assert info["classes"] == bundle["classes"]
assert info["feature_columns"] == bundle["feature_columns"]
info["medians"] = pipeline["impute"].statistics_.tolist()
info["roots"] = []
offset = 0
# sklearn stores nodes in preorder. The left child follows its parent.
# Each fixed-width record holds feature, threshold, right child and leaf votes.
with gzip.open(out / "forest.bin", "wb", compresslevel=5) as stream:
    for estimator in pipeline["model"].estimators_:
        tree = estimator.tree_
        internal = tree.children_left >= 0
        assert np.all(tree.children_left[internal] == np.flatnonzero(internal) + 1)
        nodes = np.zeros((tree.node_count, 3 + len(info["classes"])), dtype="<f8")
        nodes[internal, 0] = tree.feature[internal] + 1
        nodes[internal, 1] = tree.threshold[internal]
        nodes[internal, 2] = tree.children_right[internal] + offset
        nodes[~internal, 3:] = tree.value[~internal, 0]
        stream.write(nodes.tobytes())
        info["roots"].append(offset)
        offset += tree.node_count
(out / "model.json").write_text(json.dumps(info, allow_nan=False))
shutil.copy(root / "tests/fixtures/sample_flows.csv", out)
(out / ".nojekyll").touch()
