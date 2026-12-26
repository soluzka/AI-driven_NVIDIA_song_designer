"""Fail if the Mastering pass stops being clear, stops matching the source, or clips.

    .venv\\Scripts\\python tools\\check_master_spectrum.py
    .venv\\Scripts\\python tools\\check_master_spectrum.py --url "http://127.0.0.1:8000/?mastertest=1"
    .venv\\Scripts\\python tools\\check_master_spectrum.py --dump

The measure lives in the page (window.masterSelfTest), not in this file: it renders one fixed
band song (the first whole sections, about 10 s) through the real renderLibrarySong, puts that
song through the real masterProcess (the same chain the Master it button runs) and reports
each band's share of power before and after, plus peak, loudness and the WAV header. Opening
the page as ?mastertest=1 runs it and hands the answer to ?report= so a headless browser can
read it. --dump prints the raw measurement without judging it.

What it guards, band by band (share of total power, dB):

  mud 200-320 Hz       falls, the low-mid buildup that hides detail is still cleared
  presence 2500-5000   rises, the clarity the panel promises is still there
  air 10-16 kHz        rises, the top is still open
  bass 60-120 Hz       stays put, the low end is not reshaped
  sub 0-32 Hz          does not rise, no rumble is added
  body 500-2000 Hz     stays put, the take still sounds like itself
  every band           moves less than 6 dB, so this is a tone pass, not a re-voicing

and the output itself: 24-bit WAV at the source's own rate, channel count and length, with
the peak at -1 dBFS and a sane loudness.
"""

import argparse
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_URL = "https://browser.bpiersing.workers.dev/?mastertest=1"

# Peak window around the -1 dBFS ceiling in public/index.html.
PEAK_MIN_DB = -1.2
PEAK_MAX_DB = -0.85
# Loudness window for the finished master.
RMS_MIN_DB = -20.0
RMS_MAX_DB = -6.0

# band prefix -> (min delta, max delta) in dB; None means no bound on that side.
# Measured on the rendered song: mud -2.2, presence +0.9, air +2.3, bass -1.7,
# sub -3.8, body +0.3, top +2.9. The bounds sit outside those with room to spare
# and still fail when the clarity pass is gone (deltas near zero) or the take is
# re-voiced (a band moving like the 6 dB cap).
BOUNDS = {
    "mud": (None, -1.0),
    "presence": (0.5, None),
    "air": (1.0, None),
    "bass": (-2.5, 2.5),
    "sub": (None, 0.5),
    "body": (-2.5, 2.5),
    "top": (-4.5, 4.5),
}
EVERY_BAND = (-6.0, 6.0)

BROWSERS = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
]


def find_browser():
    for path in BROWSERS:
        if os.path.exists(path):
            return path
    for name in ("msedge", "chrome", "chromium", "google-chrome"):
        found = shutil.which(name)
        if found:
            return found
    raise SystemExit("No Edge or Chrome found, so the page cannot be measured. "
                     "Install one, or measure later.")


def parse_answer(text):
    if text.startswith("MASTERTEST-ERROR"):
        raise SystemExit("The page could not run the test: " + text[:400])
    marker = text.find("MASTERTEST ")
    if marker < 0:
        raise SystemExit("Unreadable answer from the page: " + text[:400])
    return json.loads(text[marker + len("MASTERTEST "):])


class _Collector(http.server.BaseHTTPRequestHandler):
    """Takes the one answer the page navigates to."""

    def do_GET(self):
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        if "result" in query:
            self.server.answer = query["result"][0]
            self.server.done.set()
        self.send_response(204)
        self.end_headers()

    def log_message(self, *args):
        pass


def run_page(browser, url):
    # The page navigates to ?report= with its answer instead of a --dump-dom
    # snapshot: offline audio rendering does not follow virtual time, so a dump
    # can arrive before the render has finished.
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Collector)
    server.answer = None
    server.done = threading.Event()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    report = "http://127.0.0.1:%d/" % server.server_address[1]
    separator = "&" if "?" in url else "?"
    target = url + separator + "report=" + urllib.parse.quote(report, safe=":/")

    profile = tempfile.mkdtemp(prefix="master-spectrum-")
    command = [
        browser,
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--autoplay-policy=no-user-gesture-required",
        "--user-data-dir=" + profile,
        target,
    ]
    proc = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        if not server.done.wait(420):
            raise SystemExit("The page did not report a result within 420 s: " + url)
        return parse_answer(server.answer)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
        server.shutdown()
        server.server_close()


def check(report):
    problems = []
    source, output = report["source"], report["output"]

    if output["rate"] != source["rate"]:
        problems.append("sample rate changed: %s -> %s" % (source["rate"], output["rate"]))
    if output["channels"] != source["channels"]:
        problems.append("channel count changed: %s -> %s" % (source["channels"], output["channels"]))
    if abs(output["seconds"] - source["seconds"]) > 0.05:
        problems.append("length changed: %s s -> %s s" % (source["seconds"], output["seconds"]))
    if output["bits"] != 24:
        problems.append("WAV is %s-bit, expected 24-bit" % output["bits"])
    if output["bytes"] != output["expectedBytes"]:
        problems.append("WAV size %s, expected %s" % (output["bytes"], output["expectedBytes"]))
    if not (PEAK_MIN_DB <= output["peakDb"] <= PEAK_MAX_DB):
        problems.append("peak %.1f dBFS outside %.1f..%.1f" % (
            output["peakDb"], PEAK_MIN_DB, PEAK_MAX_DB))
    if not (RMS_MIN_DB <= output["rmsDb"] <= RMS_MAX_DB):
        problems.append("loudness %.1f dB RMS outside %.1f..%.1f" % (
            output["rmsDb"], RMS_MIN_DB, RMS_MAX_DB))

    for row in report["rows"]:
        key = row["band"].split()[0]
        lo, hi = BOUNDS.get(key, EVERY_BAND)
        lo = EVERY_BAND[0] if lo is None else lo
        hi = EVERY_BAND[1] if hi is None else hi
        if not (lo <= row["delta"] <= hi):
            problems.append("%s moved %+.1f dB (allowed %+.1f..%+.1f)" % (
                row["band"], row["delta"], lo, hi))
    return problems


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default=DEFAULT_URL)
    parser.add_argument("--dump", action="store_true",
                        help="print the raw measurement and exit without judging it")
    args = parser.parse_args()

    browser = find_browser()
    print("browser:", os.path.basename(browser))
    print("page:   ", args.url, flush=True)
    report = run_page(browser, args.url)
    if args.dump:
        print(json.dumps(report, indent=2))
        return 0

    source, output = report["source"], report["output"]
    print("source: %s s, %s Hz, %s ch, %s bpm, peak %.1f dBFS, %.1f dB RMS" % (
        source["seconds"], source["rate"], source["channels"], source["bpm"],
        source["peakDb"], source["rmsDb"]))
    print("master: %s s, %s Hz, %s ch, %s-bit WAV, peak %.1f dBFS, %.1f dB RMS, trim %+.1f dB"
          % (output["seconds"], output["rate"], output["channels"], output["bits"],
             output["peakDb"], output["rmsDb"], output["trimDb"]))
    print()
    print("%-24s %8s %8s %8s" % ("band", "before", "after", "delta"))
    for row in report["rows"]:
        print("%-24s %7.1f  %7.1f  %+7.1f" % (
            row["band"], row["before"], row["after"], row["delta"]))
    print()

    problems = check(report)
    if problems:
        for problem in problems:
            print("FAIL  " + problem)
        return 1
    print("the master kept the source and got clearer: %d bands, peak %.1f dBFS, %s-bit WAV"
          % (len(report["rows"]), output["peakDb"], output["bits"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
