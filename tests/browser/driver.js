/* Joue un scénario dans la page et écrit ce qu'elle montre, en JSON, dans un élément caché d'id « selftest ». */
(async () => {
  const out = { scene: mock.scene };
  const $ = (id) => document.getElementById(id);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (what, cond, ms = 30000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error("timeout waiting for " + what);
      await wait(20);
    }
  };
  const page = location.pathname.split("/").pop();
  const figures = () => Object.fromEntries([...document.querySelectorAll(".figures dd")].map((dd) => [dd.id, dd.textContent]));
  let download = null;
  HTMLAnchorElement.prototype.click = function () {
    download = { name: this.download, href: this.href };
  };
  URL.revokeObjectURL = () => {};

  try {
    if (page === "logger.html" && mock.scene !== "idle") {
      mock.noService = mock.scene === "nologger";
      const before = $("status").textContent;
      $("connect").click();
      // Connecté (la ligne de l'appareil apparaît), ou revenu au repos avec un message d'erreur.
      await until("connected", () => !$("device").hidden || (!$("connect").disabled && $("status").textContent !== before && !$("status").textContent.endsWith("…")));
      out.afterConnect = { status: $("status").textContent, device: $("device").textContent, go: $("go").disabled };
      if (mock.scene !== "nologger") {
        out.capacity = $("capacity").textContent;
        $("setup").requestSubmit();
        await until("running", () => !$("stop").disabled);
        mock.advance(mock.scene === "running" ? 754 : 300);
        await wait(1200);
        out.running = { status: $("status").textContent, figures: figures(), aria: $("strip").getAttribute("aria-label"), settingsLocked: $("recording").disabled };
        if (mock.scene === "downloaded") {
          $("stop").click();
          await until("stopped", () => !$("go").disabled);
          $("fetch").click();
          await until("downloaded", () => $("traces").children.length === 1);
          await wait(100);
          $("traces").querySelector("button").click();
          const csv = await (await fetch(download.href)).text();
          const lines = csv.split("\n");
          out.trace = { name: download.name, entry: $("traces").firstChild.textContent, lines: lines.length, columns: lines[0].split(";").length, row: lines[1500].slice(0, 60) };
        }
      }
    }
    if (page === "flash.html" && mock.scene !== "idle") {
      const files = new DataTransfer();
      files.items.add(mock.firmwareFile());
      $("firmware").files = files.files;
      $("firmware").dispatchEvent(new Event("change"));
      await until("file read", () => !$("go").disabled);
      out.chosen = { status: $("status").textContent, about: $("about").textContent };
      if (mock.scene !== "chosen") {
        mock.stallAt = mock.scene === "writing" ? 330 : -1;
        mock.silent = mock.scene === "nosync";
        $("setup").requestSubmit();
        await until("started", () => $("go").disabled);
        if (mock.scene === "writing") await until("stalled", () => $("f-written").textContent.startsWith("330"));
        else await until("finished", () => !$("go").disabled, 60000);
      }
    }
  } catch (error) {
    out.error = String(error && error.stack ? error.stack : error);
  }
  // Laisse la bande se dessiner ; Chrome headless ne produit pas toujours d'image, d'où le délai de secours.
  await Promise.race([new Promise((resolve) => requestAnimationFrame(() => resolve())), wait(200)]);
  out.final = { status: $("status") && $("status").textContent, figures: figures(), aria: $("strip") && $("strip").getAttribute("aria-label"), journal: [...document.querySelectorAll("#journal li")].map((li) => li.lastChild.textContent) };
  out.lang = document.documentElement.lang;
  out.title = document.title;
  const pre = document.createElement("pre");
  pre.id = "selftest";
  pre.hidden = true;
  pre.textContent = JSON.stringify(out);
  document.body.append(pre);
})();
