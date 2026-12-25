Cordial Web - built version
===========================
Serve this folder with the included server (it sends the COOP/COEP/CORP headers SharedArrayBuffer needs):

    python3 run-dev-server.py          # then open http://127.0.0.1:8000/

Pages:  /                launcher            /gl-smoke.html        GL triangle through Blink -> WebGL2
        /gl-smoke.html?program=sw-smoke   CPU software-render smoke test

Use Chrome or Firefox (tested: Firefox 162 with software WebGL2 only). To play: Settings -> Roblox -> import an
x86-64 Roblox .apk/.xapk (verified and unpacked in the browser), then press Roblox. build/ contains Blink
(wasm), cordial-run, cordial-session and an x86-64 sysroot taken from the build machine's glibc.
A real Roblox launch has NOT been verified. See FINAL_AUDIT_TASKS_1-5.md in the source archive.
