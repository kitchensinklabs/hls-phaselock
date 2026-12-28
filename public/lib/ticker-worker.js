// Dedicated 50 ms (20 Hz) background-safe heartbeat worker.
// Drives the PLL identically whether the tab is focused or inactive, giving a
// low-lag 250 ms 5-sample median window while UI/chart paints stay throttled to 10 fps.
setInterval(() => postMessage(0), 50);
