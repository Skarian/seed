import urllib.error

from worker.diagnostics import error_details, write_event


def test_exception_omits_private_text_and_rotates_private_evidence(tmp_path):
    try:
        raise urllib.error.HTTPError(
            "https://files.example/file?token=secret-value", 403, "privateWorker7462", {}, None
        )
    except Exception as exc:
        details = error_details(exc)
    (tmp_path / "diagnostics.jsonl").write_bytes(b"x" * (2 * 1024 * 1024))
    assert write_event(tmp_path, "download.failed", details)
    assert (tmp_path / "diagnostics.previous.jsonl").stat().st_size == 2 * 1024 * 1024
    text = (tmp_path / "diagnostics.jsonl").read_text()
    assert "secret-value" not in text
    assert details == {"type": "HTTPError"}
    assert "privateWorker7462" not in text
