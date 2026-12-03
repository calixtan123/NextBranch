"""Fixture-only tests for the paced TfL arrival evidence runner."""
import importlib.util
from pathlib import Path
import sys
import json
import io
import http.client

import pytest

SCRIPT = Path(__file__).parents[2] / "scripts" / "capture-tfl-arrivals.py"
SPEC = importlib.util.spec_from_file_location("capture_tfl_arrivals", SCRIPT)
runner = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
sys.modules[SPEC.name] = runner
SPEC.loader.exec_module(runner)


class Clock:
    def __init__(self): self.value = 0.0
    def now(self): return self.value
    def sleep(self, duration): self.value += duration


def response(status=200, body=None, retry_after=None):
    return runner.Response(status, retry_after, body if body is not None else [], 12, 22, "arrivals")


def test_triads_are_serial_paced_and_redacted():
    clock = Clock()
    paths = []
    capture = runner.PacedCapture("secret", 30, lambda path: paths.append(path) or response(body=[{"id": "a", "secret": "drop"}]), clock.now, clock.sleep)
    manifest = runner.capture_triads(capture, "northern", ["940GZZLUCTN"])
    assert paths == [
        "/Line/northern/Arrivals/940GZZLUCTN",
        "/Line/northern/Arrivals",
        "/Line/northern/Arrivals/940GZZLUCTN",
    ]
    assert clock.value == 4.0
    assert manifest["triads"][0]["samples"][0]["records"] == [{"id": "a"}]


def test_rolling_headroom_counts_failed_attempts():
    clock = Clock()
    capture = runner.PacedCapture("secret", 1, lambda _: response(500), clock.now, clock.sleep)
    assert capture.fetch("/Line/northern/Arrivals/a").status == 500
    with pytest.raises(runner.CaptureStopped, match="Rolling"):
        capture.fetch("/Line/northern/Arrivals/a")


def test_429_stops_and_retains_safe_retry_after():
    clock = Clock()
    capture = runner.PacedCapture("secret", 30, lambda _: response(429, retry_after="61"), clock.now, clock.sleep)
    with pytest.raises(runner.CaptureStopped, match="Retry-After: 61"):
        capture.fetch("/Line/northern/Arrivals/a")


def test_untrusted_header_and_nested_values_do_not_reach_evidence():
    assert runner.parse_retry_after("x\\nsecret") is None
    assert runner.redacted_records([{"id": "safe", "towards": {"secret": "drop"}, "destinationName": "https://api.tfl.gov.uk/?app_key=secret"}]) == [{"id": "safe"}]
    assert runner.redacted_records([{"id": "actual-secret", "towards": "%61ctual-secret", "destinationName": "?app_key=actual-secret"}], "actual-secret") == [{}]


def test_cli_writes_partial_redacted_429_manifest_without_secret(monkeypatch, tmp_path):
    output = tmp_path / "partial.json"
    monkeypatch.setenv("TFL_API_KEY", "actual-secret")
    monkeypatch.setattr(runner, "live_request", lambda _: lambda _: response(429, [{"id": "actual-secret", "towards": "app_key=actual-secret"}], "9"))
    with pytest.raises(SystemExit, match="TfL returned 429"):
        runner.main(["--live", "--line", "northern", "--stop", "a", "--available-headroom", "30", "--output", str(output)])
    evidence = output.read_text()
    assert "actual-secret" not in evidence
    assert json.loads(evidence)["triads"][0]["samples"][0]["status"] == 429


def test_live_transport_keeps_key_out_of_redacted_records(monkeypatch):
    class Raw:
        status = 200
        headers = {"Retry-After": None}
        def read(self, _: int): return b'[{"id":"safe","towards":"app_key=actual-secret"}]'
        def __enter__(self): return self
        def __exit__(self, *_): return False
    observed = []
    class Opener:
        def open(self, url, timeout):
            observed.append((url, timeout))
            return Raw()
    monkeypatch.setattr(runner.urllib.request, "build_opener", lambda *_: Opener())
    result = runner.live_request("actual-secret")("/Line/northern/Arrivals")
    assert "actual-secret" in observed[0][0]
    assert runner.redacted_records(result.body) == [{"id": "safe"}]


def test_malformed_json_keeps_status_and_byte_count(monkeypatch):
    class Raw:
        status = 200
        headers = {"Retry-After": None}
        def read(self, _: int): return b"not-json"
        def __enter__(self): return self
        def __exit__(self, *_): return False
    class Opener:
        def open(self, *_, **__): return Raw()
    monkeypatch.setattr(runner.urllib.request, "build_opener", lambda *_: Opener())
    result = runner.live_request("secret")("/Line/northern/Arrivals")
    assert (result.status, result.response_bytes, result.body_kind) == (200, 8, "malformed")


@pytest.mark.parametrize("error", [
    ConnectionResetError("actual-secret"),
    http.client.IncompleteRead(b"actual-secret"),
])
def test_cli_preserves_samples_when_a_response_body_read_fails(monkeypatch, tmp_path, error):
    """Persist earlier samples and a redacted failure when a body read breaks."""
    class Raw(io.BytesIO):
        status = 200
        headers = {}

        def read(self, size):
            if self.getvalue() == b"broken":
                raise error
            return super().read(size)

    bodies = iter([b"[]", b"broken", b"[]"])
    class Opener:
        def open(self, *_args, **_kwargs):
            return Raw(next(bodies))

    monkeypatch.setenv("TFL_API_KEY", "actual-secret")
    monkeypatch.setattr(runner.urllib.request, "build_opener", lambda *_: Opener())
    clock = Clock()
    paced_capture = runner.PacedCapture
    monkeypatch.setattr(runner, "PacedCapture", lambda *args: paced_capture(*args, clock.now, clock.sleep))
    output = tmp_path / "capture.json"

    assert runner.main(["--live", "--line", "northern", "--stop", "a", "--available-headroom", "3", "--output", str(output)]) == 0

    evidence = output.read_text()
    samples = json.loads(evidence)["triads"][0]["samples"]
    assert [item["bodyKind"] for item in samples] == ["empty", "read-error", "empty"]
    assert samples[1]["status"] == 200
    assert samples[1]["records"] == []
    assert "actual-secret" not in evidence


def test_live_requires_explicit_opt_in_without_network(monkeypatch, tmp_path):
    monkeypatch.setenv("TFL_API_KEY", "secret")
    with pytest.raises(SystemExit, match="Refusing network"):
        runner.main(["--line", "northern", "--stop", "a", "--available-headroom", "30", "--output", str(tmp_path / "x.json")])


@pytest.mark.parametrize(
    ("headroom", "candidate_status", "expected_count", "stop_reason"),
    [
        pytest.param(3, 200, 3, None, id="complete"),
        pytest.param(2, 200, 2, "Rolling available-headroom", id="headroom"),
        pytest.param(3, 429, 2, "Retry-After: 61", id="rate-limited"),
    ],
)
def test_cli_captures_all_lines_at_reference_stop(
    monkeypatch, tmp_path, headroom, candidate_status, expected_count, stop_reason
):
    """Persist the candidate and stop before an after request when required."""
    stop = "940GZZLUCTN"
    stop_path = f"/Line/northern/Arrivals/{stop}"
    candidate_path = f"/StopPoint/{stop}/Arrivals"
    candidate_records = [
        {"id": "north-1", "lineId": "northern"},
        {"id": "other-1", "lineId": "another-line"},
    ]
    candidate_response = response(
        candidate_status,
        [dict(record, secret="drop", towards="fixture-secret") for record in candidate_records],
        "61" if candidate_status == 429 else None,
    )
    observed = []
    clock = Clock()

    def request(path):
        observed.append((path, clock.now()))
        return candidate_response if path == candidate_path else response()

    monkeypatch.setenv("TFL_API_KEY", "fixture-secret")
    monkeypatch.setattr(runner, "live_request", lambda _: request)
    paced_capture = runner.PacedCapture
    monkeypatch.setattr(runner, "PacedCapture", lambda *args: paced_capture(*args, clock.now, clock.sleep))
    output = tmp_path / "capture.json"
    args = [
        "--live", "--line", "northern", "--stop", stop, "--candidate", "all-lines-at-stop",
        "--available-headroom", str(headroom), "--output", str(output),
    ]

    if stop_reason is None:
        assert runner.main(args) == 0
    else:
        with pytest.raises(SystemExit) as stopped:
            runner.main(args)
        assert stop_reason in str(stopped.value)

    assert observed == [(stop_path, 0.0), (candidate_path, 2.0), (stop_path, 4.0)][:expected_count]
    evidence = output.read_text()
    assert "fixture-secret" not in evidence
    manifest = json.loads(evidence)
    assert manifest["format"] == "tfl-arrival-capture/v1"
    triad, = manifest["triads"]
    assert (triad["lineId"], triad["stopAreaId"]) == ("northern", stop)
    samples = triad["samples"]
    assert [item["kind"] for item in samples] == ["before", "all_lines_at_stop", "after"][:expected_count]
    assert samples[1]["records"] == candidate_records
    assert samples[1]["status"] == candidate_status
    assert samples[1]["retryAfter"] == candidate_response.retry_after
    if stop_reason is None:
        assert "stopped" not in manifest
    else:
        assert stop_reason in manifest["stopped"]["reason"]
