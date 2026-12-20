/* منزّل الفيديوهات — واجهة الصفحة */
(function () {
  "use strict";

  var cfg = null;
  var current = null;      // {kind, id, startedAt, payload}
  var lastId = null;       // آخر رسالة اتقرأت من قناة النتايج
  var pollTimer = null;
  var tickTimer = null;
  var info = null;         // نتيجة المعاينة
  var quality = "best";
  var lastHb = 0;

  var $ = function (id) { return document.getElementById(id); };
  var RAW = function (file) {
    return "https://raw.githubusercontent.com/" + cfg.repo + "/main/" + file;
  };

  /* ---------------------------------------------------------------- utils */
  function show(id) { $(id).classList.remove("is-hidden"); }
  function hide(id) { $(id).classList.add("is-hidden"); }
  function only(id) {
    ["steps", "preview", "result", "err"].forEach(function (k) {
      if (k === id) show(k); else hide(k);
    });
  }
  function clearAll() { ["steps", "preview", "result", "err"].forEach(hide); }
  function humanSize(bytes) {
    if (!bytes) return "";
    var mb = bytes / (1024 * 1024);
    if (mb >= 1024) return (mb / 1024).toFixed(2) + " جيجا";
    if (mb >= 1) return mb.toFixed(1) + " ميجا";
    return Math.max(1, Math.round(bytes / 1024)) + " كيلو";
  }
  function humanDur(sec) {
    sec = Math.round(sec || 0);
    var m = Math.floor(sec / 60), s = sec % 60;
    if (m >= 60) return Math.floor(m / 60) + ":" + String(m % 60).padStart(2, "0") + ":" + String(s).padStart(2, "0");
    return m + ":" + String(s).padStart(2, "0");
  }
  function newId() {
    var raw = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
      : String(Date.now()) + Math.random().toString(16).slice(2);
    return raw.replace(/[^a-z0-9]/gi, "").slice(0, 24);
  }
  function err(title, body) {
    clearAll();
    $("err-title").textContent = title;
    $("err-body").textContent = body || "";
    show("err");
    current = null;
    try { localStorage.removeItem("vdl_job"); } catch (e) {}
    stopTimer();
    scheduleEvents(45000);
  }
  function startTimer() {
    $("timer").textContent = "0";
    stopTimer();
    tickTimer = setInterval(function () {
      if (!current) return;
      var s = Math.round((Date.now() - current.startedAt) / 1000);
      $("timer").textContent = String(s);
      if (s === 25) $("steps-sub").textContent = "لسه بنجهّز، التحميل بياخد من دقيقة لدقيقتين.";
    }, 1000);
  }
  function stopTimer() { if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } }
  function stopPolling() { if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; } }

  /* ---------------------------------------------------------------- events */
  function setPill(up) {
    var pill = $("pill");
    if (up) {
      pill.className = "pill pill-ok";
      pill.textContent = "الخدمة شغالة";
    } else {
      pill.className = "pill pill-warn";
      pill.textContent = "الخدمة واقفة مؤقتًا";
    }
  }

  function scheduleEvents(ms) {
    stopPolling();
    pollTimer = setTimeout(pollEvents, ms);
  }

  function pollEvents() {
    if (!cfg) return;
    var url = cfg.out_url + "/json?poll=1&since=" + (lastId || "45m");
    fetch(url, { cache: "no-store" })
      .then(function (r) { return r.text(); })
      .then(function (txt) {
        var got = false;
        (txt || "").split("\n").forEach(function (line) {
          if (!line.trim()) return;
          var ev;
          try { ev = JSON.parse(line); } catch (e) { return; }
          if (ev.event !== "message") return;
          lastId = ev.id || lastId;
          got = true;
          var body;
          try { body = JSON.parse(ev.message); } catch (e) { return; }
          handleEvent(body);
        });
        if (got && lastHb && Date.now() - lastHb < 900000) setPill(true);
        scheduleEvents(current ? 3000 : 45000);
      })
      .catch(function () { scheduleEvents(current ? 5000 : 60000); });
  }

  function handleEvent(ev) {
    if (!ev || !ev.type) return;
    if (ev.type === "hb" || ev.type === "boot") {
      lastHb = Date.now();
      setPill(true);
      return;
    }
    if (ev.type !== "job" || !current || ev.job !== current.id) return;

    if (ev.state === "working") {
      $("steps-title").textContent = ev.kind === "info" ? "بنجيب بيانات الفيديو…" : "بنحمّل الفيديو…";
      if (ev.step) $("steps-sub").textContent = ev.step;
      return;
    }
    if (ev.state === "done") {
      stopTimer();
      if (ev.kind === "info") onInfo(ev.data || {});
      else onDone(ev);
      return;
    }
    if (ev.state === "error") {
      err("مش عارف أكمّل", ev.error || "حصل خطأ غير معروف.");
    }
  }

  /* ---------------------------------------------------------------- submit */
  function submit(kind, extra) {
    var payload = Object.assign({ id: newId(), kind: kind, at: Date.now() }, extra || {});
    var send = function (base, mode) {
      var url = base + "/publish?message=" + encodeURIComponent(JSON.stringify(payload));
      return fetch(url, { mode: mode || "cors" }).then(function (res) {
        if (mode !== "no-cors" && !res.ok) throw new Error("publish " + res.status);
        return true;
      });
    };
    return send(cfg.in_url).catch(function () {
      return send("https://ntfy.sh/" + cfg.topic, "no-cors");
    }).then(function () {
      current = { kind: kind, id: payload.id, startedAt: Date.now(), payload: payload };
      try { localStorage.setItem("vdl_job", JSON.stringify(current)); } catch (e) {}
      startTimer();
      scheduleEvents(1500);
      return payload;
    });
  }

  /* ---------------------------------------------------------------- views */
  function onInfo(job) {
    info = job;
    current = null;
    try { localStorage.removeItem("vdl_job"); } catch (e) {}
    only("preview");

    $("p-thumb").style.display = "";
    $("p-thumb").src = job.thumb || "";
    $("p-thumb").onerror = function () { this.style.display = "none"; };
    $("p-title").textContent = job.title || "فيديو";
    var bits = [];
    if (job.uploader) bits.push(job.uploader);
    if (job.duration) bits.push(humanDur(job.duration));
    if (job.kind === "playlist") bits.push((job.count || 0) + " فيديو في القائمة");
    $("p-meta").textContent = bits.join(" · ");

    var box = $("qualities");
    box.innerHTML = "";
    var list = [{ h: "best", label: "أعلى جودة" }];
    (job.formats || []).forEach(function (f) { list.push({ h: String(f.h), label: f.h + "p" }); });
    quality = "best";
    list.forEach(function (q) {
      var b = document.createElement("button");
      b.className = "chip" + (q.h === quality ? " is-on" : "");
      b.textContent = q.label;
      b.dataset.q = q.h;
      b.disabled = $("audio").checked;
      b.onclick = function () {
        quality = q.h;
        Array.prototype.forEach.call(box.children, function (c) {
          c.classList.toggle("is-on", c.dataset.q === quality);
        });
      };
      box.appendChild(b);
    });

    if (job.kind === "playlist") {
      $("p-note").textContent = "قائمة التشغيل هتنزل كملف مضغوط ZIP (أول 20 فيديو).";
      $("audio").checked = false;
      $("audio").disabled = true;
    } else {
      $("audio").disabled = false;
      $("p-note").textContent = "";
    }
  }

  function onDone(ev) {
    current = null;
    try { localStorage.removeItem("vdl_job"); } catch (e) {}
    only("result");
    var file = ev.file || {};
    $("r-video").src = file.url || "";
    $("r-video").poster = ev.thumb || "";
    $("r-dl").href = file.url || "#";
    $("r-meta").textContent = [ev.title, humanSize(file.size),
      "خد " + Math.max(1, Math.round((ev.took || 0) / 60)) + " دقيقة"].filter(Boolean).join(" · ");
    $("r-share").onclick = function () {
      var text = (ev.title || "فيديو") + "\n" + (file.url || "");
      if (navigator.share) navigator.share({ title: ev.title || "فيديو", text: text }).catch(function () {});
      else navigator.clipboard.writeText(text).then(function () { $("r-share").textContent = "اتنسخ"; });
    };
  }

  /* ---------------------------------------------------------------- history */
  function loadHistory() {
    var box = $("history");
    box.innerHTML = '<p class="muted">بنحمّل القائمة…</p>';
    fetch(RAW("history.json"), { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var items = (data.items || []).slice(0, 60);
        if (!items.length) {
          box.innerHTML = '<p class="muted">مفيش تحميلات لسه.</p>';
          return;
        }
        box.innerHTML = "";
        items.forEach(function (it) {
          var row = document.createElement("div");
          row.className = "h-item";
          var img = document.createElement("img");
          img.src = it.thumb || "icon-192.png";
          img.alt = "";
          img.onerror = function () { this.src = "icon-192.png"; };
          var txt = document.createElement("div");
          txt.className = "h-txt";
          var t = document.createElement("strong");
          t.textContent = it.title || "فيديو";
          var s = document.createElement("span");
          var d = new Date((it.at || 0) * 1000);
          s.textContent = [humanSize(it.size),
            it.audio ? "صوت" : (it.quality && it.quality !== "best" ? it.quality + "p" : "أعلى جودة"),
            d.toLocaleDateString("ar-EG")].filter(Boolean).join(" · ");
          txt.appendChild(t); txt.appendChild(s);
          var a = document.createElement("a");
          a.className = "h-dl";
          a.href = it.url;
          a.textContent = "تنزيل";
          a.setAttribute("download", "");
          row.appendChild(img); row.appendChild(txt); row.appendChild(a);
          box.appendChild(row);
        });
      })
      .catch(function () {
        box.innerHTML = '<p class="muted">مش قادر أجيب القائمة دلوقتي.</p>';
      });
  }

  /* ---------------------------------------------------------------- wiring */
  function readTime(input) {
    var v = (input.value || "").replace(/\D/g, "");
    if (!v) return null;
    if (v.length !== 4) return "bad";
    var ss = parseInt(v.slice(2), 10);
    if (ss > 59) return "bad";
    return v;
  }

  function wire() {
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (tab) {
      tab.onclick = function () {
        Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (t) {
          t.classList.toggle("is-on", t === tab);
        });
        var name = tab.dataset.tab;
        $("view-get").classList.toggle("is-hidden", name !== "get");
        $("view-mine").classList.toggle("is-hidden", name !== "mine");
        if (name === "mine") loadHistory();
      };
    });

    $("btn-info").onclick = function () {
      var url = ($("url").value || "").trim();
      if (!/^https?:\/\/[^\s]+\.[^\s]+/.test(url)) {
        err("اللينك مش صحيح", "الصق لينك فيديو كامل يبدأ بـ http أو https.");
        return;
      }
      hide("err"); hide("result"); hide("preview");
      show("steps");
      $("steps-title").textContent = "بنجهّز المعاينة…";
      $("steps-sub").textContent = "الخدمة بتستلم الطلب في خلال ثواني، وبعدها بيبدأ الشغل.";
      $("btn-info").disabled = true;
      submit("info", { url: url }).catch(function () {
        err("مش قادر أبعت الطلب", "اتأكد من النت وجرّب تاني.");
      }).then(function () { $("btn-info").disabled = false; });
    };

    $("btn-dl").onclick = function () {
      if (!info) return;
      var audio = $("audio").checked;
      var clip = $("clip").checked;
      var start = null, end = null;
      if (clip) {
        start = readTime($("start"));
        end = readTime($("end"));
        if (start === "bad" || end === "bad") {
          err("وقت الجزء مش مظبوط", "اكتب الوقت ٤ أرقام بالشكل MMSS، مثال 0123 يعني دقيقة و٢٣ ثانية.");
          return;
        }
        if (!start || !end) {
          err("كمّل وقت الجزء", "اكتب بداية ونهاية الجزء، ٤ أرقام لكل واحد (MMSS).");
          return;
        }
        if (parseInt(start, 10) >= parseInt(end, 10)) {
          err("وقت النهاية لازم يكون بعد البداية", "راجع الأرقام.");
          return;
        }
      }
      hide("err"); hide("preview");
      show("steps");
      $("steps-title").textContent = "بنحمّل الفيديو…";
      $("steps-sub").textContent = "التحميل بياخد من دقيقة لدقيقتين.";
      $("btn-dl").disabled = true;
      submit("dl", {
        url: ($("url").value || "").trim(),
        title: info.title || "",
        thumb: info.thumb || "",
        quality: audio ? "best" : quality,
        audio: audio,
        start: start, end: end,
        playlist: info.kind === "playlist"
      }).catch(function () {
        err("مش قادر أبعت الطلب", "اتأكد من النت وجرّب تاني.");
      }).then(function () { $("btn-dl").disabled = false; });
    };

    $("clip").onchange = function () {
      $("clip-box").classList.toggle("is-hidden", !this.checked);
    };
    $("audio").onchange = function () {
      Array.prototype.forEach.call($("qualities").children, function (c) {
        c.disabled = $("audio").checked;
      });
    };
    ["start", "end"].forEach(function (id) {
      $(id).addEventListener("input", function () {
        this.value = (this.value || "").replace(/\D/g, "").slice(0, 4);
      });
    });
    $("err-again").onclick = function () { clearAll(); window.scrollTo({ top: 0, behavior: "smooth" }); };
    $("r-again").onclick = function () {
      clearAll();
      $("url").value = "";
      info = null;
      window.scrollTo({ top: 0, behavior: "smooth" });
    };
  }

  /* ---------------------------------------------------------------- boot */
  function restore() {
    var raw = null;
    try { raw = localStorage.getItem("vdl_job"); } catch (e) {}
    if (!raw) return;
    try {
      var saved = JSON.parse(raw);
      if (Date.now() - saved.startedAt > 900000) { localStorage.removeItem("vdl_job"); return; }
      current = saved;
      show("steps");
      $("steps-title").textContent = saved.kind === "info" ? "بنجهّز المعاينة…" : "بنحمّل الفيديو…";
      startTimer();
    } catch (e) {}
  }

  fetch("config.json", { cache: "no-store" })
    .then(function (r) { return r.json(); })
    .then(function (c) {
      cfg = c;
      wire();
      restore();
      pollEvents();
      setInterval(function () {
        if (lastHb && Date.now() - lastHb > 900000) setPill(false);
      }, 60000);
    })
    .catch(function () {
      err("الصفحة مش مظبوطة", "ملف الإعدادات مش موجود. افتح الصفحة من اللينك الرسمي.");
    });
})();
