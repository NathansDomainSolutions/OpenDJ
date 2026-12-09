// Test windows stay off the desktop you're using. On Linux the window's class (the Wayland
// app_id) comes from the app's desktop name; the Hyprland rule "oscardj_tests" sends class
// "oscardj-test" to workspace 9 without focus. main.js names the real app's desktop entry,
// so the test name is pinned here. CDJ_TEST_HEADLESS=1 runs with no window at all.
// Require this first, before any window exists. Tests that don't set userData get their own
// (~/.config/oscardj-test), never the real library.
'use strict';
const { app } = require('electron');
if (process.platform === 'linux') {
  app.setName('oscardj-test');
  app.setDesktopName('oscardj-test.desktop');
  app.setDesktopName = () => {};
  if (process.env.CDJ_TEST_HEADLESS) app.commandLine.appendSwitch('ozone-platform', 'headless');
}
