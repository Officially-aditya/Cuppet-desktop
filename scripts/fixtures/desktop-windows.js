// JavaScript for Automation. Compiled as a temporary AppKit app by the live
// macOS stress test. Only creates and changes this app's own two windows.
ObjC.import('AppKit');

function run() {
  const env = $.NSProcessInfo.processInfo.environment;
  const dir = ObjC.unwrap(env.objectForKey('FIXTURE_DIR'));
  const title = ObjC.unwrap(env.objectForKey('FIXTURE_TITLE'));
  const has = (name) => $.NSFileManager.defaultManager.fileExistsAtPath(dir + '/' + name);
  const signal = (name) => $.NSData.data.writeToFileAtomically(dir + '/' + name, true);
  // Expose the minimized Accessibility state without relying on the Dock
  // accepting a minimize request from a sandboxed, temporary applet.
  let Window = $.NSWindow;
  if (ObjC.unwrap(env.objectForKey('FIXTURE_CONTROL_MINIMIZE')) === '1') {
    ObjC.registerSubclass({
      name: 'PickerTestWindow',
      superclass: 'NSWindow',
      methods: {
        isAccessibilityMinimized: {
          types: ['bool', []],
          implementation: function () { return has('minimize') && !has('restore'); },
        },
      },
    });
    Window = $.PickerTestWindow;
  }
  function makeWindow(x, color) {
    const frame = $.NSMakeRect(x, 80, 320, 200);
    const win = Window.alloc.initWithContentRectStyleMaskBackingDefer(frame, 15, 2, false);
    win.releasedWhenClosed = false;
    win.title = title;
    win.backgroundColor = color;
    win.orderFront(null);
    return win;
  }
  // Use saturated Display P3 primaries so a wide-gamut display doesn't
  // map the sRGB green primary into a mixture of three channels.
  const primary = (r, g, b) => $.NSColor.colorWithDisplayP3RedGreenBlueAlpha(r, g, b, 1);
  const target = makeWindow(300, primary(0, 0, 1));
  const other = makeWindow(380, primary(1, 0, 0));
  const toggle = (win) => {
    const button = $.NSButton.alloc.initWithFrame($.NSMakeRect(16, 12, 180, 26));
    button.setButtonType(3); // NSSwitchButton
    button.title = 'Test toggle';
    win.contentView.addSubview(button);
    return button;
  };
  const selectedToggle = toggle(target);
  const otherToggle = toggle(other);
  // A momentary button with no immediate state change, like an AXPress
  // which starts an asynchronous browser navigation.
  let loadedAt = 0;
  let presses = 0;
  ObjC.registerSubclass({
    name: 'DelayedPage',
    superclass: 'NSObject',
    methods: {
      'loadPage:': {
        types: ['void', ['id']],
        implementation: function () {
          presses++;
          loadedAt = Date.now() + 650;
        },
      },
    },
  });
  const handler = $.DelayedPage.alloc.init;
  const load = $.NSButton.alloc.initWithFrame($.NSMakeRect(16, 44, 180, 26));
  load.title = 'Load page';
  load.target = handler;
  load.action = 'loadPage:';
  target.contentView.addSubview(load);
  signal('ready');
  let resized = false;
  let closed = false;
  let switched = false;
  const deadline = Date.now() + 300000;
  while (!has('quit') && Date.now() < deadline) {
    if (loadedAt && Date.now() >= loadedAt) {
      loadedAt = 0;
      load.title = 'Page loaded';
    }
    if (has('check-page') && !has('checked-page')) {
      signal('page-presses-' + presses);
      signal('checked-page');
    }
    if (has('hide') && !has('hidden')) {
      $.NSApplication.sharedApplication.hide(null);
      signal('hidden');
    }
    if (has('unhide') && !has('unhidden')) {
      $.NSApplication.sharedApplication.unhide(null);
      other.makeKeyAndOrderFront(null);
      signal('unhidden');
    }
    if (!switched && has('switch')) {
      other.makeKeyAndOrderFront(null);
      switched = true;
      signal('switched');
    }
    if (has('agent-switch') && !has('agent-switched')) {
      other.makeKeyAndOrderFront(null);
      signal('agent-switched');
    }
    if (has('check-toggle') && !has('checked')) {
      signal('values-' + selectedToggle.state + '-' + otherToggle.state);
      other.makeKeyAndOrderFront(null);
      signal('checked');
    }
    if (has('check-background') && !has('checked-background')) {
      signal('background-values-' + selectedToggle.state + '-' + otherToggle.state);
      signal('checked-background');
    }
    if (!resized && has('resize')) {
      target.setContentSize($.NSMakeSize(420, 280));
      target.backgroundColor = primary(0, 1, 0);
      target.display;
      resized = true;
      signal('resized');
    }
    if (!closed && has('close')) {
      target.close;
      closed = true;
      signal('closed');
    }
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.03));
  }
  if (!closed) target.close;
  other.close;
}
