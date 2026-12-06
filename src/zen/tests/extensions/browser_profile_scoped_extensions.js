/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { XPCShellContentUtils } = ChromeUtils.importESModule(
  "resource://testing-common/XPCShellContentUtils.sys.mjs"
);
const { ContextualIdentityService } = ChromeUtils.importESModule(
  "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs"
);
XPCShellContentUtils.initMochitest(this);
const server = XPCShellContentUtils.createHttpServer({
  hosts: ["www.example.com"],
});
server.registerPathHandler("/", (request, response) => {
  response.setHeader("Content-Type", "text/html; charset=UTF-8", false);
  response.write("<!DOCTYPE html><html><body>Page</body></html>");
});
const PAGE_URL = "http://www.example.com/";

const ID_A = "zen-scoped-a@tests.zen-browser.app";
const ID_B = "zen-scoped-b@tests.zen-browser.app";

function restrictedPref(id) {
  return `extensions.userContextIsolation.${id}.restricted`;
}

function loadMarkerExtension(id, marker) {
  return ExtensionTestUtils.loadExtension({
    useAddonManager: "temporary",
    manifest: {
      browser_specific_settings: { gecko: { id } },
      content_scripts: [
        {
          matches: ["<all_urls>"],
          js: ["content.js"],
          run_at: "document_end",
        },
      ],
    },
    files: {
      "content.js": `document.documentElement.setAttribute("${marker}", "1");`,
    },
  });
}

async function getMarkers(userContextId) {
  let tab = BrowserTestUtils.addTab(gBrowser, PAGE_URL, {
    skipAnimation: true,
    userContextId,
  });
  await BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, PAGE_URL);
  // Both scripts run at document_end of the same load, so once the page has
  // loaded either marker would already be present.
  let markers = await SpecialPowers.spawn(tab.linkedBrowser, [], () => ({
    a: content.document.documentElement.hasAttribute("data-zen-a"),
    b: content.document.documentElement.hasAttribute("data-zen-b"),
  }));
  BrowserTestUtils.removeTab(tab);
  return markers;
}

add_task(async function test_content_scripts_respect_restricted_profiles() {
  await SpecialPowers.pushPrefEnv({
    set: [
      [restrictedPref(ID_A), "[1]"],
      [restrictedPref(ID_B), "[0]"],
    ],
  });
  let extA = loadMarkerExtension(ID_A, "data-zen-a");
  let extB = loadMarkerExtension(ID_B, "data-zen-b");
  await extA.startup();
  await extB.startup();

  let inDefault = await getMarkers(0);
  ok(inDefault.a, "A runs in the default profile");
  ok(!inDefault.b, "B does not run in the default profile");

  let inProfile = await getMarkers(1);
  ok(!inProfile.a, "A does not run in profile 1");
  ok(inProfile.b, "B runs in profile 1");

  // Clearing the restriction applies to the next load, without a reload of
  // the extension.
  await SpecialPowers.pushPrefEnv({ clear: [[restrictedPref(ID_A)]] });
  inProfile = await getMarkers(1);
  ok(inProfile.a, "A runs in profile 1 once unrestricted");

  await SpecialPowers.popPrefEnv();
  await SpecialPowers.popPrefEnv();
  await extA.unload();
  await extB.unload();
});

add_task(async function test_about_addons_profiles_row() {
  let ext = loadMarkerExtension(ID_A, "data-zen-a");
  await ext.startup();

  let win = await BrowserAddonUI.openAddonsMgr(
    "addons://detail/" + encodeURIComponent(ID_A)
  );
  let doc = win.document;
  let row;
  await TestUtils.waitForCondition(() => {
    row = doc.querySelector(".addon-detail-row-zen-profiles");
    return row && !row.hidden;
  }, "Profiles row is shown");
  ok(!row.nextElementSibling.hidden, "Profiles help row is shown");

  let boxes = row.querySelectorAll(
    'input[type="checkbox"][name="zen-profiles"]'
  );
  let ids = Array.from(boxes, box => Number(box.value));
  let expected = [
    0,
    ...ContextualIdentityService.getPublicIdentities().map(
      i => i.userContextId
    ),
  ];
  Assert.deepEqual(ids, expected, "One checkbox per profile, Default first");
  ok(
    Array.from(boxes).every(box => box.checked),
    "All profiles are allowed by default"
  );

  let box = row.querySelector('input[name="zen-profiles"][value="1"]');
  box.click();
  is(
    Services.prefs.getStringPref(restrictedPref(ID_A), ""),
    "[1]",
    "Unticking a profile restricts it"
  );

  box.click();
  ok(
    !Services.prefs.prefHasUserValue(restrictedPref(ID_A)),
    "Ticking it again clears the restriction"
  );

  BrowserTestUtils.removeTab(gBrowser.selectedTab);
  await ext.unload();
});

const ID_UI = "zen-scoped-ui@tests.zen-browser.app";

async function openProfileTab(userContextId) {
  let tab = BrowserTestUtils.addTab(gBrowser, PAGE_URL, {
    skipAnimation: true,
    userContextId,
  });
  await BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, PAGE_URL);
  await BrowserTestUtils.switchTab(gBrowser, tab);
  return tab;
}

function getActionNode(id) {
  let widgetId = id.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  return CustomizableUI.getWidget(`${widgetId}-browser-action`).forWindow(
    window
  ).node;
}

async function hasMenuItem(tab, label) {
  let menu = document.getElementById("contentAreaContextMenu");
  let shown = BrowserTestUtils.waitForEvent(menu, "popupshown");
  await BrowserTestUtils.synthesizeMouseAtCenter(
    "body",
    { type: "contextmenu", button: 2 },
    tab.linkedBrowser
  );
  await shown;
  let found = Array.from(menu.querySelectorAll("menuitem")).some(
    item => item.label == label && !item.hidden
  );
  let hidden = BrowserTestUtils.waitForEvent(menu, "popuphidden");
  menu.hidePopup();
  await hidden;
  return found;
}

add_task(async function test_toolbar_button_and_menus_follow_profiles() {
  let ext = ExtensionTestUtils.loadExtension({
    useAddonManager: "temporary",
    manifest: {
      browser_specific_settings: { gecko: { id: ID_UI } },
      permissions: ["menus"],
      browser_action: { default_title: "Scoped" },
      page_action: { show_matches: ["<all_urls>"] },
    },
    background() {
      browser.browserAction.onClicked.addListener(tab => {
        browser.test.sendMessage("clicked", tab?.cookieStoreId ?? null);
      });
      browser.menus.create(
        { id: "scoped", title: "ScopedMenu", contexts: ["page"] },
        () => browser.test.sendMessage("menu-ready")
      );
    },
  });
  await ext.startup();
  await ext.awaitMessage("menu-ready");

  let allowedTab = await openProfileTab(0);
  let restrictedTab = await openProfileTab(1);
  let node = getActionNode(ID_UI);
  let button = node.querySelector(".unified-extensions-item-action-button");
  ok(!node.hidden, "Button is shown before any restriction");
  let pageAction = PageActions.actionForID(
    ID_UI.toLowerCase().replace(/[^a-z0-9_-]/g, "_")
  );
  await TestUtils.waitForCondition(
    () => !pageAction.getDisabled(window),
    "Address bar button is shown before any restriction"
  );

  Services.prefs.setStringPref(restrictedPref(ID_UI), "[1]");
  ok(node.hidden, "Unticking the selected tab's profile hides the button");
  await TestUtils.waitForCondition(
    () => pageAction.getDisabled(window),
    "Address bar button is hidden in the restricted profile"
  );
  ok(
    !(await hasMenuItem(restrictedTab, "ScopedMenu")),
    "No menu item in the restricted profile"
  );
  // A click that still reaches the hidden button must not be dispatched: the
  // first click the extension sees is the one from the allowed tab.
  button.click();

  await BrowserTestUtils.switchTab(gBrowser, allowedTab);
  ok(!node.hidden, "Button is shown in an allowed profile");
  await TestUtils.waitForCondition(
    () => !pageAction.getDisabled(window),
    "Address bar button is shown in an allowed profile"
  );
  ok(
    await hasMenuItem(allowedTab, "ScopedMenu"),
    "Menu item is shown in an allowed profile"
  );
  button.click();
  is(
    await ext.awaitMessage("clicked"),
    "firefox-default",
    "Only the click in the allowed profile reaches the extension"
  );

  await BrowserTestUtils.switchTab(gBrowser, restrictedTab);
  ok(node.hidden, "Switching back to the restricted profile hides it again");
  Services.prefs.clearUserPref(restrictedPref(ID_UI));
  ok(!node.hidden, "Ticking the profile again shows the button");

  BrowserTestUtils.removeTab(allowedTab);
  BrowserTestUtils.removeTab(restrictedTab);
  await ext.unload();
});

add_task(async function test_open_pages_follow_profile_changes() {
  let ext = ExtensionTestUtils.loadExtension({
    useAddonManager: "temporary",
    manifest: {
      browser_specific_settings: { gecko: { id: ID_A } },
      content_scripts: [
        {
          matches: ["<all_urls>"],
          js: ["content.js"],
          css: ["content.css"],
          run_at: "document_end",
        },
      ],
    },
    files: {
      "content.css": "body { text-transform: uppercase; }",
      "content.js": `
        let root = document.documentElement;
        root.dataset.zenRuns = Number(root.dataset.zenRuns || 0) + 1;
        setInterval(() => (root.dataset.zenBeat = Date.now()), 20);
      `,
    },
  });
  await ext.startup();

  let tab = await openProfileTab(1);
  let read = () =>
    SpecialPowers.spawn(tab.linkedBrowser, [], () => {
      let { zenRuns, zenBeat } = content.document.documentElement.dataset;
      return {
        runs: Number(zenRuns || 0),
        beat: Number(zenBeat || 0),
        css: content.getComputedStyle(content.document.body).textTransform,
      };
    });
  let isTicking = async () => {
    let before = (await read()).beat;
    // eslint-disable-next-line mozilla/no-arbitrary-setTimeout
    await new Promise(resolve => setTimeout(resolve, 300));
    return (await read()).beat != before;
  };

  ok(await isTicking(), "Content script runs in the open page");
  is((await read()).css, "uppercase", "Content style is applied");

  Services.prefs.setStringPref(restrictedPref(ID_A), "[1]");
  await TestUtils.waitForCondition(
    async () => !(await isTicking()),
    "Unticking the profile stops the script without a reload"
  );
  is((await read()).css, "none", "Content style is removed");
  is((await read()).runs, 1, "The script ran once so far");

  Services.prefs.clearUserPref(restrictedPref(ID_A));
  await TestUtils.waitForCondition(
    async () => (await read()).runs == 2,
    "Ticking the profile again runs the script without a reload"
  );
  ok(await isTicking(), "The script is running again");
  is((await read()).css, "uppercase", "Content style is applied again");

  BrowserTestUtils.removeTab(tab);
  await ext.unload();
});

add_task(async function test_uninstall_clears_restriction() {
  let ext = loadMarkerExtension(ID_A, "data-zen-a");
  await ext.startup();
  Services.prefs.setStringPref(restrictedPref(ID_A), "[1]");
  await ext.unload();
  await TestUtils.waitForCondition(
    () => !Services.prefs.prefHasUserValue(restrictedPref(ID_A)),
    "Uninstalling the extension clears its restriction"
  );
});

add_task(async function test_own_pages_stay_accessible() {
  const ID_OWN = "zen-scoped-own@tests.zen-browser.app";
  await SpecialPowers.pushPrefEnv({ set: [[restrictedPref(ID_OWN), "[0]"]] });
  let ext = ExtensionTestUtils.loadExtension({
    useAddonManager: "temporary",
    manifest: {
      browser_specific_settings: { gecko: { id: ID_OWN } },
      permissions: ["tabs"],
    },
    files: {
      "page.html": `<!DOCTYPE html><meta charset="utf-8"><script src="page.js"></script>`,
      "page.js": async () => {
        let tab = await browser.tabs.getCurrent();
        let reply = await browser.runtime.sendMessage("ping");
        browser.test.sendMessage("page", { id: tab.id, reply });
      },
    },
    background() {
      browser.runtime.onMessage.addListener(async () => "pong");
      browser.test.onMessage.addListener(async msg => {
        if (msg == "open-tab") {
          let tab = await browser.tabs.create({ url: "page.html" });
          browser.test.sendMessage("opened-tab", tab?.id ?? null);
        } else if (msg == "open-window") {
          let win = await browser.windows.create({
            url: "page.html",
            type: "popup",
          });
          browser.test.sendMessage(
            "opened-window",
            win.tabs.map(tab => tab.id)
          );
        } else if (msg == "query") {
          let tabs = await browser.tabs.query({});
          browser.test.sendMessage(
            "queried",
            tabs.map(tab => tab.id)
          );
        }
      });
    },
  });
  await ext.startup();

  ext.sendMessage("open-tab");
  let tabId = await ext.awaitMessage("opened-tab");
  Assert.notStrictEqual(tabId, null, "tabs.create returns the new tab");
  Assert.deepEqual(
    await ext.awaitMessage("page"),
    { id: tabId, reply: "pong" },
    "The extension's page works in a restricted profile"
  );

  let newWindow = BrowserTestUtils.waitForNewWindow();
  ext.sendMessage("open-window");
  let windowTabIds = await ext.awaitMessage("opened-window");
  is(windowTabIds.length, 1, "windows.create returns the new tab");
  is(
    (await ext.awaitMessage("page")).id,
    windowTabIds[0],
    "The extension's popup window works in a restricted profile"
  );
  await BrowserTestUtils.closeWindow(await newWindow);

  let tab = gBrowser.tabs.find(t =>
    t.linkedBrowser.currentURI.spec.endsWith("/page.html")
  );
  let loaded = BrowserTestUtils.browserLoaded(
    tab.linkedBrowser,
    false,
    PAGE_URL
  );
  BrowserTestUtils.startLoadingURIString(tab.linkedBrowser, PAGE_URL);
  await loaded;
  ext.sendMessage("query");
  ok(
    !(await ext.awaitMessage("queried")).includes(tabId),
    "Access ends once the tab shows a website"
  );

  BrowserTestUtils.removeTab(tab);
  await ext.unload();
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_opened_tabs_use_space_profile() {
  const ID_OPENER = "zen-scoped-opener@tests.zen-browser.app";
  let originalSpace = gZenWorkspaces.getWorkspaces()[0];
  await gZenWorkspaces.createAndSaveWorkspace(
    "Profile Space",
    undefined,
    false,
    1
  );
  let spaceId = gZenWorkspaces.activeWorkspace;
  let ext = ExtensionTestUtils.loadExtension({
    useAddonManager: "temporary",
    manifest: {
      browser_specific_settings: { gecko: { id: ID_OPENER } },
      permissions: ["tabs", "cookies"],
    },
    files: { "page.html": `<!DOCTYPE html><meta charset="utf-8">` },
    background() {
      browser.test.onMessage.addListener(async url => {
        let tab = await browser.tabs.create({ url });
        browser.test.sendMessage("opened", tab?.cookieStoreId ?? null);
      });
    },
  });
  await ext.startup();

  async function open(url) {
    let opened = BrowserTestUtils.waitForNewTab(gBrowser, null, true);
    ext.sendMessage(url);
    let cookieStoreId = await ext.awaitMessage("opened");
    let tab = await opened;
    let { userContextId } = tab;
    BrowserTestUtils.removeTab(tab);
    return { cookieStoreId, userContextId };
  }

  Assert.deepEqual(
    await open(PAGE_URL),
    { cookieStoreId: "firefox-default", userContextId: 0 },
    "Without restrictions, an extension opens tabs in the default profile"
  );

  await SpecialPowers.pushPrefEnv({
    set: [[restrictedPref(ID_OPENER), "[0]"]],
  });
  Assert.deepEqual(
    await open(PAGE_URL),
    { cookieStoreId: "firefox-container-1", userContextId: 1 },
    "Restricted in the default profile, it opens tabs in the space's profile"
  );
  is(
    (await open("page.html")).userContextId,
    0,
    "Its own pages still open in the default profile"
  );
  await SpecialPowers.popPrefEnv();

  await SpecialPowers.pushPrefEnv({
    set: [[restrictedPref(ID_OPENER), "[0,1]"]],
  });
  Assert.deepEqual(
    await open(PAGE_URL),
    { cookieStoreId: null, userContextId: 0 },
    "Restricted in the space's profile too, the tab stays in the default one"
  );
  await SpecialPowers.popPrefEnv();

  await ext.unload();
  await gZenWorkspaces.changeWorkspace(originalSpace);
  await gZenWorkspaces.removeWorkspace(spaceId);
});

add_task(async function test_shortcuts_follow_profiles() {
  const ID_ACTION = "zen-scoped-keys-action@tests.zen-browser.app";
  const ID_COMMAND = "zen-scoped-keys-command@tests.zen-browser.app";
  const { ExtensionCommon } = ChromeUtils.importESModule(
    "resource://gre/modules/ExtensionCommon.sys.mjs"
  );
  await SpecialPowers.pushPrefEnv({
    set: [
      [restrictedPref(ID_ACTION), "[1]"],
      [restrictedPref(ID_COMMAND), "[0]"],
    ],
  });
  // Both use the same shortcut, so each press says which one got it.
  let actionExt = ExtensionTestUtils.loadExtension({
    useAddonManager: "temporary",
    manifest: {
      browser_specific_settings: { gecko: { id: ID_ACTION } },
      browser_action: { default_title: "Keys" },
      commands: {
        _execute_browser_action: {
          suggested_key: { default: "Alt+Shift+F9" },
        },
      },
    },
    background() {
      browser.browserAction.onClicked.addListener(() =>
        browser.test.sendMessage("fired")
      );
    },
  });
  let commandExt = ExtensionTestUtils.loadExtension({
    useAddonManager: "temporary",
    manifest: {
      browser_specific_settings: { gecko: { id: ID_COMMAND } },
      commands: { shared: { suggested_key: { default: "Alt+Shift+F9" } } },
    },
    background() {
      browser.commands.onCommand.addListener(() =>
        browser.test.sendMessage("fired")
      );
      browser.test.onMessage.addListener(async shortcut => {
        await browser.commands.update({ name: "shared", shortcut });
        browser.test.sendMessage("updated");
      });
    },
  });
  await actionExt.startup();
  await commandExt.startup();

  let keysOff = id =>
    document
      .getElementById(`ext-keyset-id-${ExtensionCommon.makeWidgetId(id)}`)
      .hasAttribute("disabled");
  let press = () =>
    EventUtils.synthesizeKey("KEY_F9", { altKey: true, shiftKey: true });

  let defaultTab = await openProfileTab(0);
  let personalTab = await openProfileTab(1);

  ok(keysOff(ID_ACTION), "Shortcuts are off in a restricted profile");
  ok(!keysOff(ID_COMMAND), "Shortcuts stay on in an allowed profile");
  press();
  await commandExt.awaitMessage("fired");

  await BrowserTestUtils.switchTab(gBrowser, defaultTab);
  ok(!keysOff(ID_ACTION), "Shortcuts come back in an allowed profile");
  ok(
    keysOff(ID_COMMAND),
    "Shortcuts go off when switching to a restricted one"
  );
  press();
  await actionExt.awaitMessage("fired");

  commandExt.sendMessage("Alt+Shift+F10");
  await commandExt.awaitMessage("updated");
  ok(keysOff(ID_COMMAND), "Changed shortcuts are still off");

  await SpecialPowers.pushPrefEnv({
    set: [
      [restrictedPref(ID_ACTION), "[0]"],
      [restrictedPref(ID_COMMAND), "[1]"],
    ],
  });
  ok(keysOff(ID_ACTION), "Restricting the open tab's profile turns them off");
  ok(!keysOff(ID_COMMAND), "Allowing the open tab's profile turns them on");
  EventUtils.synthesizeKey("KEY_F10", { altKey: true, shiftKey: true });
  await commandExt.awaitMessage("fired");
  await SpecialPowers.popPrefEnv();

  BrowserTestUtils.removeTab(defaultTab);
  BrowserTestUtils.removeTab(personalTab);
  await actionExt.unload();
  await commandExt.unload();
  await SpecialPowers.popPrefEnv();
});
