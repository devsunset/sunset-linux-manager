// Apply the saved skin/language before first paint (no flash).
(function () {
  try {
    var skin = localStorage.getItem("slm-skin");
    if (skin !== "light" && skin !== "sunset") skin = "dark";
    document.documentElement.dataset.skin = skin;
    document.documentElement.style.background =
      skin === "light" ? "#f6f8fa" : skin === "sunset" ? "#17100a" : "#0d1117";
    var lang = localStorage.getItem("slm-lang");
    if (lang !== "ko" && lang !== "en") {
      lang = (navigator.language || "").toLowerCase().indexOf("ko") === 0 ? "ko" : "en";
    }
    document.documentElement.lang = lang;
  } catch (e) { /* storage unavailable: defaults apply */ }
})();
