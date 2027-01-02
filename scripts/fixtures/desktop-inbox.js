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
    '<div role="dialog" aria-label="Confirm changes">' +
    '<button aria-label="Delete permanently" onclick="this.setAttribute(\'aria-label\', \'Removed draft\')">Remove</button></div>' +
    `<button id="pointer" style="position:absolute;right:0;top:0;width:140px;height:68px">Pointer test</button>
     <input id="slider" type="range" value="0" aria-label="Drag here"
            style="display:none;position:absolute;margin:0;left:326px;top:22px;height:20px;width:120px">
     <script>
       const target = document.getElementById('pointer');
       const slider = document.getElementById('slider');
       let downs = 0, ups = 0, intermediate = false;
       target.onmousedown = () => downs++;
       target.onmouseup = () => ups++;
       target.onclick = e => {
         if (downs === 1 && e.detail === 1) {
           setTimeout(() => target.textContent = 'Delayed ' + downs + '/' + ups, 1250);
         }
       };
       target.ondblclick = () => {
         target.textContent = 'Double ' + downs + '/' + ups;
         slider.style.display = 'block';
       };
       slider.onmousedown = () => downs++;
       slider.oninput = () => {
         if (slider.valueAsNumber > 5 && slider.valueAsNumber < 60) intermediate = true;
       };
       slider.onmouseup = () => {
         ups++;
         if (intermediate && slider.valueAsNumber >= 70 && slider.valueAsNumber <= 85)
           target.textContent = 'Dragged ' + downs + '/' + ups;
       };
     </script>`, $.NSURL.URLWithString('about:blank'));
  const field = $.NSTextField.alloc.initWithFrame($.NSMakeRect(16, 148, 300, 26));
  field.setAccessibilityLabel('Search mail');
  win.contentView.addSubview(field);
  const subject = $.NSTextField.labelWithString('Application confirmation');
  subject.setFrame($.NSMakeRect(16, 100, 300, 26));
  subject.setAccessibilityLabel('Application confirmation');
  win.contentView.addSubview(subject);

  let searchButton;
  ObjC.registerSubclass({
    name: 'InboxActions',
    superclass: 'NSObject',
    methods: {
      'searchMail:': {
        types: ['void', ['id']],
        implementation: function () {
          searchButton.title = 'Results for ' + ObjC.unwrap(field.stringValue);
          signal('search-submitted');
        },
      },
      'deleteMail:': {
        types: ['void', ['id']],
        implementation: function (sender) { sender.title = 'Draft deleted'; signal('delete-pressed'); },
      },
      'signIn:': {
        types: ['void', ['id']],
        implementation: function () { signal('add-secure'); },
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
    return control;
  }
  searchButton = button('Search', 'searchMail:', 148);
  searchButton.keyEquivalent = '\r';
  field.target = handler;
  field.action = 'searchMail:';
  button('Delete', 'deleteMail:', 100);
  button('Sign in', 'signIn:', 52);
  win.makeKeyAndOrderFront(null);
  win.makeFirstResponder(field);
  const deadline = Date.now() + 60000;
  while (web.isLoading && Date.now() < deadline) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.03));
  }
  signal('ready');
  const secure = $.NSSecureTextField.alloc.initWithFrame($.NSMakeRect(16, 52, 300, 26));
  secure.stringValue = 'fixture-secret-value';
  // AXValue writes can bypass text delegate callbacks. Watch the field in
  // the app's run loop and highlight just the proposed inline completion.
  const prefix = '📬 pay';
  const suffix = 'ment details';
  while (!has('quit') && Date.now() < deadline) {
    if (ObjC.unwrap(field.stringValue) === prefix) {
      field.stringValue = prefix + suffix;
      field.currentEditor.setSelectedRange($.NSMakeRange(prefix.length, suffix.length));
    }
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
