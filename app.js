/* منزّل الفيديوهات — واجهة الصفحة */
(function () {
  "use strict";

  var cfg = null;
  var current = null;      // {kind, id, startedAt, payload}
  var pollTimer = null;
  var tickTimer = null;
  var info = null;         // نتيجة المعاينة
  var quality = "best";
  var serviceUp = false;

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
    stopPolling();
  }
  function startTimer(label) {
    $("timer").textContent = "0";
    stopTimer();
    tickTimer = setInterval(function () {
      if (!current) return;
      var s = Math.round((Date.now() - current.startedAt) / 1000);
      $("timer").textContent = String(s);
      if (s === 25) {
        $("steps-sub").textContent = "لسه بنجهّز، التحميل بياخد من دقيقة لدقيقتين.";
      }
    }, 1000);
  }
  function stopTimer() { if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } }
  function stopPolling() { if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; } }

  /* ---------------------------------------------------------------- service */
  function checkService() {
    return fetch(RAW("status.json") + "?t=" + Date.now(), { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (st) {
        var age = Math.floor(Date.now() / 1000) - (st.heartbeat || 0);
        serviceUp = age < 900;
        var pill = $("pill");
        if (serviceUp) {
          pill.className = "pill pill-ok";
          pill.textContent = "الخدمة شغالة";
        } else {
          pill.className = "pill pill-warn";
          pill.textContent = "الخدمة واقفة مؤقتًا";
        }
        return st;
      })
      .catch(function () {
        var pill = $("pill");
        pill.className = "pill pill-warn";
        pill.textContent = "مش قادر أتأكد من الخدمة";
        return null;
      });
  }

  /* ---------------------------------------------------------------- submit */
  function submit(kind, extra) {
    var payload = Object.assign({ id: newId(), kind: kind, at: Date.now() }, extra || {});
    return fetch("https://ntfy.sh/" + cfg.topic, {
      method: "POST",
      body: JSON.stringify(payload),
      headers: { "Content-Type": "text/plain" }
    }).then(function (res) {
      if (!res.ok) throw new Error("publish " + res.status);
      current = { kind: kind, id: payload.id, startedAt: Date.now(), payload: payload };
      try { localStorage.setItem("vdl_job", JSON.stringify(current)); } catch (e) {}
      startTimer();
      poll();
      return payload;
    });
  }

  function poll() {
    if (!current) return;
    stopPolling();
    fetch(RAW("status.json") + "?t=" + Date.now(), { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (st) {
        var job = (st.jobs || {})[current.id];
        var age = Math.floor(Date.now() / 1000) - (st.heartbeat || 0);
        serviceUp = age < 900;
        if (!job) {
          if (Date.now() - current.startedAt > 240000) {
            err("الخدمة مش مستجيبة دلوقتي",
              "الطلب اتسجل بس الخدمة مش شغالة. جرّب تاني بعد شوية، والطلب هيتنفذ أول ما ترجع.");
            return;
          }
          pollTimer = setTimeout(poll, 3000);
          return;
        }
        if (job.state === "working") {
          $("steps-title").textContent = current.kind === "info"
            ? "بنجيب بيانات الفيديو…" : "بنحمّل الفيديو…";
          $("steps-sub").textContent = job.step || "شغالين عليه.";
          pollTimer = setTimeout(poll, 3000);
          return;
        }
        if (job.state === "done") {
          stopTimer();
          if (current.kind === "info") onInfo(job);
          else onDone(job);
          return;
        }
        if (job.state === "error") {
          err("مش عارف أكمّل", job.error || "حصل خطأ غير معروف.");
          return;
        }
        pollTimer = setTimeout(poll, 3000);
      })
      .catch(function () {
        pollTimer = setTimeout(poll, 4000);
      });
  }

  /* ---------------------------------------------------------------- views */
  function onInfo(job) {
    info = job;
    current = null;
    try { localStorage.removeItem("vdl_job"); } catch (e) {}
    only("preview");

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
    (job.formats || []).forEach(function (f) {
      list.push({ h: String(f.h), label: f.h + "p" });
    });
    list.forEach(function (q) {
      var b = document.createElement("button");
      b.className = "chip" + (q.h === quality ? " is-on" : "");
      b.textContent = q.label;
      b.dataset.q = q.h;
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

  function onDone(job) {
    current = null;
    try { localStorage.removeItem("vdl_job"); } catch (e) {}
    only("result");
    var file = job.file || {};
    $("r-video").src = file.url || "";
    $("r-video").poster = job.thumb || "";
    $("r-dl").href = file.url || "#";
    $("r-meta").textContent = [job.title, humanSize(file.size), "خد " + Math.max(1, Math.round((job.took || 0) / 60)) + " دقيقة"]
      .filter(Boolean).join(" · ");
    $("r-share").onclick = function () {
      var text = (job.title || "فيديو") + "\n" + (file.url || "");
      if (navigator.share) navigator.share({ title: job.title || "فيديو", text: text }).catch(function () {});
      else navigator.clipboard.writeText(text).then(function () { $("r-share").textContent = "اتنسخ"; });
    };
  }

  /* ---------------------------------------------------------------- history */
  function loadHistory() {
    var box = $("history");
    box.innerHTML = '<p class="muted">بنحمّل القائمة…</p>';
    fetch(RAW("history.json") + "?t=" + Date.now(), { cache: "no-store" })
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
          s.textContent = [humanSize(it.size), it.audio ? "صوت" : (it.quality && it.quality !== "best" ? it.quality + "p" : "أعلى جودة"),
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
    var mm = parseInt(v.slice(0, 2), 10), ss = parseInt(v.slice(2), 10);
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
      poll();
    } catch (e) {}
  }

  fetch("config.json", { cache: "no-store" })
    .then(function (r) { return r.json(); })
    .then(function (c) {
      cfg = c;
      wire();
      checkService();
      setInterval(checkService, 60000);
      restore();
    })
    .catch(function () {
      err("الصفحة مش مظبوطة", "ملف الإعدادات مش موجود. افتح الصفحة من اللينك الرسمي.");
    });
})();
