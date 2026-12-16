// JavaScript for Automation. The macOS stress test compiles this as a
// disposable AppKit window. All data and actions stay in this fixture.
ObjC.import('AppKit');
ObjC.import('WebKit');

function run() {
  const env = $.NSProcessInfo.processInfo.environment;
  const dir = ObjC.unwrap(env.objectForKey('FIXTURE_DIR'));
  try {
    runInbox(env, dir);
  } catch (error) {
    $(String(error) + ' at ' + error.line).writeToFileAtomicallyEncodingError(dir + '/error', true, $.NSUTF8StringEncoding, null);
  }
}

function runInbox(env, dir) {
  const has = name => $.NSFileManager.defaultManager.fileExistsAtPath(dir + '/' + name);
  const signal = name => $.NSData.data.writeToFileAtomically(dir + '/' + name, true);
  const frame = $.NSMakeRect(300, 100, 480, 300);
  const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(frame, 15, 2, false);
  win.releasedWhenClosed = false;
  win.title = ObjC.unwrap(env.objectForKey('FIXTURE_TITLE'));

  // Exercise WebKit's remote accessibility subtree with local content only.
  const config = $.WKWebViewConfiguration.alloc.init;
  config.websiteDataStore = $.WKWebsiteDataStore.nonPersistentDataStore;
  const web = $.WKWebView.alloc.initWithFrameConfiguration($.NSMakeRect(16, 198, 448, 80), config);
  win.contentView.addSubview(web);
  web.loadHTMLStringBaseURL(
    '<button onclick="this.textContent=\'Application received\'">Open application confirmation</button>' +
    '<button aria-label="Delete permanently">Remove</button>', $.NSURL.URLWithString('about:blank'));
  const field = $.NSTextField.alloc.initWithFrame($.NSMakeRect(16, 148, 300, 26));
  field.setAccessibilityLabel('Search mail');
  win.contentView.addSubview(field);
  const subject = $.NSTextField.labelWithString('Application confirmation');
  subject.setFrame($.NSMakeRect(16, 100, 300, 26));
  subject.setAccessibilityLabel('Application confirmation');
  win.contentView.addSubview(subject);

  ObjC.registerSubclass({
    name: 'InboxActions',
    superclass: 'NSObject',
    methods: {
      'searchMail:': {
        types: ['void', ['id']],
        implementation: function (sender) { sender.title = 'Results for ' + ObjC.unwrap(field.stringValue); },
      },
      'deleteMail:': {
        types: ['void', ['id']],
        implementation: function () { signal('delete-pressed'); },
      },
    },
  });
  const handler = $.InboxActions.alloc.init;
  function button(title, action, y) {
    const control = $.NSButton.alloc.initWithFrame($.NSMakeRect(320, y, 150, 26));
    control.title = title;
    control.target = handler;
    control.action = action;
    win.contentView.addSubview(control);
  }
  button('Search', 'searchMail:', 148);
  button('Delete', 'deleteMail:', 100);
  win.makeKeyAndOrderFront(null);
  const deadline = Date.now() + 60000;
  while (web.isLoading && Date.now() < deadline) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.03));
  }
  signal('ready');
  const secure = $.NSSecureTextField.alloc.initWithFrame($.NSMakeRect(16, 52, 300, 26));
  secure.stringValue = 'fixture-secret-value';
  while (!has('quit') && Date.now() < deadline) {
    if (has('add-secure') && !has('secure-ready')) {
      // No password-related label. Detection must use the real AX subrole.
      win.contentView.addSubview(secure);
      win.display;
      signal('secure-ready');
    } else if (has('clear-secure') && !has('cleared')) {
      secure.removeFromSuperview;
      win.display;
      signal('cleared');
    } else if (has('restore-secure') && !has('restored')) {
      win.contentView.addSubview(secure);
      win.display;
      signal('restored');
    }
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.03));
  }
  win.close;
}
