/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ContextualIdentityService } = ChromeUtils.importESModule(
  "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs"
);
const { makeWidgetId } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionCommon.sys.mjs"
).ExtensionCommon;

const PAGE_URL = "https://example.com/";
const ID = "zen-profile-scoped@tests.zen-browser.app";
const RESTRICTED_PREF = `extensions.userContextIsolation.${ID}.restricted`;

function loadExtension(data = {}) {
  return ExtensionTestUtils.loadExtension({
    useAddonManager: "temporary",
    ...data,
    manifest: {
      browser_specific_settings: { gecko: { id: ID } },
      ...data.manifest,
    },
  });
}

async function openTab(userContextId) {
  let tab = BrowserTestUtils.addTab(gBrowser, PAGE_URL, { userContextId });
  await BrowserTestUtils.browserLoaded(tab.linkedBrowser);
  await BrowserTestUtils.switchTab(gBrowser, tab);
  return tab;
}

add_task(async function test_content_scripts() {
  let extension = loadExtension({
    manifest: {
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
      "content.js": () => {
        let { dataset } = document.documentElement;
        dataset.zenRuns = Number(dataset.zenRuns || 0) + 1;
      },
    },
  });
  await extension.startup();

  Services.prefs.setStringPref(RESTRICTED_PREF, "[1]");
  let tab = await openTab(1);
  let read = () =>
    SpecialPowers.spawn(tab.linkedBrowser, [], () => ({
      runs: Number(content.document.documentElement.dataset.zenRuns || 0),
      styled:
        content.getComputedStyle(content.document.body).textTransform ==
        "uppercase",
    }));
  Assert.deepEqual(
    await read(),
    { runs: 0, styled: false },
    "Content scripts do not run in a restricted profile"
  );

  Services.prefs.clearUserPref(RESTRICTED_PREF);
  await TestUtils.waitForCondition(
    async () => (await read()).runs == 1,
    "Allowing the profile runs them in the open page"
  );
  ok((await read()).styled, "Content styles are applied");

  Services.prefs.setStringPref(RESTRICTED_PREF, "[1]");
  await TestUtils.waitForCondition(
    async () => !(await read()).styled,
    "Restricting the profile stops them in the open page"
  );

  Services.prefs.clearUserPref(RESTRICTED_PREF);
  await TestUtils.waitForCondition(
    async () => (await read()).runs == 2,
    "Allowing the profile again runs them again"
  );

  BrowserTestUtils.removeTab(tab);
  await extension.unload();
});

add_task(async function test_about_addons() {
  let extension = loadExtension();
  await extension.startup();

  let win = await BrowserAddonUI.openAddonsMgr(
    "addons://detail/" + encodeURIComponent(ID)
  );
  let row = await TestUtils.waitForCondition(
    () =>
      win.document.querySelector(
        ".addon-detail-row-zen-profiles:not([hidden])"
      ),
    "The profiles row is shown"
  );
  let boxes = [...row.querySelectorAll('input[name="zen-profiles"]')];
  Assert.deepEqual(
    boxes.map(box => Number(box.value)),
    [
      0,
      ...ContextualIdentityService.getPublicIdentities().map(
        identity => identity.userContextId
      ),
    ],
    "There is one checkbox per profile, Default first"
  );
  ok(
    boxes.every(box => box.checked),
    "All profiles are allowed by default"
  );

  boxes[1].click();
  is(
    Services.prefs.getStringPref(RESTRICTED_PREF),
    `[${boxes[1].value}]`,
    "Unticking a profile restricts it"
  );
  boxes[1].click();
  ok(
    !Services.prefs.prefHasUserValue(RESTRICTED_PREF),
    "Ticking it again clears the restriction"
  );

  boxes[1].click();
  BrowserTestUtils.removeTab(gBrowser.selectedTab);
  await extension.unload();
  await TestUtils.waitForCondition(
    () => !Services.prefs.prefHasUserValue(RESTRICTED_PREF),
    "Uninstalling the extension clears its restriction"
  );
});

async function hasMenuItem(tab) {
  let menu = document.getElementById("contentAreaContextMenu");
  let shown = BrowserTestUtils.waitForPopupEvent(menu, "shown");
  await BrowserTestUtils.synthesizeMouse(
    "body",
    1,
    1,
    { type: "contextmenu", button: 2 },
    tab.linkedBrowser
  );
  await shown;
  let found = !!menu.querySelector('menuitem[label="Scoped"]');
  let hidden = BrowserTestUtils.waitForPopupEvent(menu, "hidden");
  menu.hidePopup();
  await hidden;
  return found;
}

add_task(async function test_actions_and_menus() {
  let extension = loadExtension({
    manifest: {
      permissions: ["menus"],
      browser_action: {},
      page_action: { show_matches: ["<all_urls>"] },
    },
    background() {
      let count = 0;
      browser.browserAction.onClicked.addListener(() =>
        browser.test.sendMessage("clicked", ++count)
      );
      browser.menus.create({ title: "Scoped", contexts: ["page"] }, () =>
        browser.test.sendMessage("ready")
      );
    },
  });
  let allowedTab = await openTab(0);
  let restrictedTab = await openTab(1);
  Services.prefs.setStringPref(RESTRICTED_PREF, "[1]");
  await extension.startup();
  await extension.awaitMessage("ready");

  let widgetId = makeWidgetId(ID);
  let { node } = CustomizableUI.getWidget(
    `${widgetId}-browser-action`
  ).forWindow(window);
  let action = gUnifiedExtensions.browserActionFor(
    WebExtensionPolicy.getByID(ID)
  );
  let pageAction = PageActions.actionForID(widgetId);
  let pageActionShown = shown =>
    TestUtils.waitForCondition(
      () => pageAction.getDisabled(window) != shown,
      `The address bar button is ${shown ? "shown" : "hidden"}`
    );

  ok(node.hidden, "The toolbar button is hidden in a restricted profile");
  ok(!(await hasMenuItem(restrictedTab)), "Menu items are hidden too");
  action.triggerAction(window);

  await BrowserTestUtils.switchTab(gBrowser, allowedTab);
  ok(!node.hidden, "The toolbar button is shown in an allowed profile");
  await pageActionShown(true);
  ok(await hasMenuItem(allowedTab), "Menu items are shown too");
  action.triggerAction(window);
  is(
    await extension.awaitMessage("clicked"),
    1,
    "Only the click in the allowed profile reaches the extension"
  );

  await BrowserTestUtils.switchTab(gBrowser, restrictedTab);
  await pageActionShown(false);
  Services.prefs.clearUserPref(RESTRICTED_PREF);
  ok(!node.hidden, "Allowing the selected tab's profile shows the button");
  await pageActionShown(true);

  BrowserTestUtils.removeTab(allowedTab);
  BrowserTestUtils.removeTab(restrictedTab);
  await extension.unload();
});

add_task(async function test_shortcuts() {
  let extension = loadExtension({
    manifest: {
      commands: { test: { suggested_key: { default: "Alt+Shift+F9" } } },
    },
    background() {
      let count = 0;
      browser.commands.onCommand.addListener(() =>
        browser.test.sendMessage("fired", ++count)
      );
    },
  });
  let allowedTab = await openTab(0);
  let restrictedTab = await openTab(1);
  Services.prefs.setStringPref(RESTRICTED_PREF, "[1]");
  await extension.startup();

  let keyset = document.getElementById(`ext-keyset-id-${makeWidgetId(ID)}`);
  let press = () =>
    EventUtils.synthesizeKey("KEY_F9", { altKey: true, shiftKey: true });
  ok(keyset.hasAttribute("disabled"), "Shortcuts are off in a restricted tab");
  press();

  await BrowserTestUtils.switchTab(gBrowser, allowedTab);
  ok(!keyset.hasAttribute("disabled"), "Shortcuts are on in an allowed tab");
  press();
  is(
    await extension.awaitMessage("fired"),
    1,
    "Only the press in the allowed profile reaches the extension"
  );

  Services.prefs.setStringPref(RESTRICTED_PREF, "[0]");
  ok(
    keyset.hasAttribute("disabled"),
    "Restricting the selected tab's profile turns shortcuts off"
  );

  Services.prefs.clearUserPref(RESTRICTED_PREF);
  BrowserTestUtils.removeTab(allowedTab);
  BrowserTestUtils.removeTab(restrictedTab);
  await extension.unload();
});
