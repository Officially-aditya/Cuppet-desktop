"""Run swebench 4.1.0's run_evaluation with native arm64 images.

swebench 4.1.0 always builds x86_64 images from run_evaluation, which on an M-series Mac
means QEMU emulation (slow, and conda gets OOM-killed). The harness supports arm64 specs;
this only changes the default arch and then runs the stock CLI unchanged.
Usage: python swebench_arm64.py <run_evaluation args>
"""
import functools
import runpy
import sys

import swebench.harness.test_spec.test_spec as ts

_orig = ts.make_test_spec


@functools.wraps(_orig)
def make_test_spec_arm64(*args, **kwargs):
    kwargs.setdefault("arch", "arm64")
    return _orig(*args, **kwargs)


ts.make_test_spec = make_test_spec_arm64
for name in ("swebench.harness.docker_build", "swebench.harness.prepare_images", "swebench.harness.reporting"):
    module = __import__(name, fromlist=["make_test_spec"])
    module.make_test_spec = make_test_spec_arm64

sys.argv[0] = "run_evaluation"
runpy.run_module("swebench.harness.run_evaluation", run_name="__main__", alter_sys=True)
