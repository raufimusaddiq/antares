// Applies the stored appearance before the first paint, using the same rules as src/appearance.ts.
(function () {
  var key = "antares:appearance:v1";
  var a;
  try {
    var stored = localStorage.getItem(key);
    var raw = JSON.parse(stored === null ? "{}" : stored);
    a = {
      theme: raw.theme === "light" || raw.theme === "dark" ? raw.theme : "system",
      text: raw.text === "large" || raw.text === "larger" ? raw.text : "normal",
      focus: raw.focus === true,
      sidebar: raw.sidebar === "narrow" || raw.sidebar === "wide" ? raw.sidebar : "normal",
    };
  } catch (e) {
    a = { theme: "system", text: "normal", focus: false, sidebar: "normal" };
  }
  var root = document.documentElement;
  var set = function (name, value) {
    if (value === null) root.removeAttribute(name);
    else root.setAttribute(name, value);
  };
  var color = a.theme === "system" ? null : a.theme === "dark" ? "#131210" : "#f6f3ec";
  var metas = document.querySelectorAll('meta[name="theme-color"]');
  for (var i = 0; i < metas.length; i++) metas[i].content = color || (metas[i].media.indexOf("dark") >= 0 ? "#131210" : "#f6f3ec");
  set("data-theme", a.theme === "system" ? null : a.theme);
  set("data-openui-theme", a.theme === "system" ? null : a.theme);
  root.style.setProperty("color-scheme", a.theme === "system" ? "light dark" : a.theme);
  set("data-text", a.text === "normal" ? null : a.text);
  set("data-focus", a.focus ? "" : null);
  set("data-sidebar", a.sidebar === "normal" ? null : a.sidebar);
})();