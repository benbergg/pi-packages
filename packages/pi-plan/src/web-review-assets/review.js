(function () {
  const data = JSON.parse(document.getElementById("review-data").textContent);
  const esc = (s) =>
    String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  // Theme management
  const THEME_KEY = "pi-plan-review-theme";
  const themeBtn = document.getElementById("toggle-theme");
  const getEffectiveDark = () => {
    const attr = document.documentElement.getAttribute("data-theme");
    if (attr === "dark") return true;
    if (attr === "light") return false;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  };
  const syncThemeBtn = () => {
    themeBtn.textContent = getEffectiveDark() ? "浅色" : "深色";
  };
  try {
    const savedTheme = localStorage.getItem(THEME_KEY);
    if (savedTheme === "dark" || savedTheme === "light") {
      document.documentElement.setAttribute("data-theme", savedTheme);
    }
  } catch {
    /* ignore storage restrictions */
  }
  syncThemeBtn();
  themeBtn.addEventListener("click", () => {
    const next = getEffectiveDark() ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      /* ignore */
    }
    syncThemeBtn();
    if (typeof rerenderMermaidDiagrams === "function") {
      void rerenderMermaidDiagrams();
    }
  });

  // Focus mode
  const focusBtn = document.getElementById("toggle-focus");
  focusBtn.addEventListener("click", () => {
    const active = document.body.classList.toggle("focus-mode");
    focusBtn.classList.toggle("active", active);
    focusBtn.textContent = active ? "退出专注" : "专注阅读";
    if (Array.isArray(mermaidControllers)) {
      for (const ctrl of mermaidControllers) {
        if (ctrl.canvas) updatePannableState(ctrl.canvas);
      }
    }
  });

  // Header & metadata hydration
  document.getElementById("stage-badge-text").textContent = data.stageLabel;
  document.getElementById("round-badge").textContent = "第 " + data.round + " 轮审核";
  document.getElementById("doc-title").textContent = data.title;
  document.getElementById("meta-goal").textContent = data.goal;
  document.getElementById("meta-path").textContent = data.docPath;
  document.getElementById("toc-goal-preview").textContent = data.goal;
  document.getElementById("toc-path-preview").textContent = data.docPath;
  document.getElementById("doc-strip-path").textContent = data.docPath;

  const mdText = String(data.markdown || "");
  const charCount = mdText.replace(/\s+/g, "").length;
  const readMins = Math.max(1, Math.ceil(charCount / 450));
  document.getElementById("doc-strip-stats").textContent =
    charCount.toLocaleString() + " 字 · 约 " + readMins + " 分钟阅读";

  let metaHighlights = 0;
  if (data.scope) {
    document.getElementById("meta-scope-wrap").style.display = "";
    document.getElementById("meta-scope").textContent = data.scope;
  }
  if (data.collaborationNotice) {
    const box = document.getElementById("collab-notice");
    box.textContent = data.collaborationNotice;
    box.style.display = "";
  }
  if (Array.isArray(data.milestones) && data.milestones.length) {
    metaHighlights++;
    document.getElementById("milestones-card").style.display = "";
    const doneCount = data.milestones.filter((m) => String(m).trim().startsWith("✓")).length;
    document.getElementById("milestones-stat").textContent =
      doneCount > 0 ? doneCount + "/" + data.milestones.length : data.milestones.length + " 项";
    if (doneCount > 0) {
      document.getElementById("milestones-progress-wrap").style.display = "";
      document.getElementById("milestones-progress").style.width =
        Math.round((doneCount / data.milestones.length) * 100) + "%";
    }
    document.getElementById("milestones-list").innerHTML = data.milestones
      .map((m, i) => "<li>" + (String(m).trim().startsWith("✓") || String(m).trim().startsWith("○") ? esc(m) : (i + 1) + ". " + esc(m)) + "</li>")
      .join("");
  }
  if (Array.isArray(data.decisions) && data.decisions.length) {
    metaHighlights++;
    document.getElementById("decisions-card").style.display = "";
    document.getElementById("decisions-list").innerHTML = data.decisions
      .map((d) => "<li>• " + esc(d) + "</li>")
      .join("");
  }
  if (data.riskSummary) {
    metaHighlights++;
    document.getElementById("risk-card").style.display = "";
    document.getElementById("risk-summary").textContent = data.riskSummary;
  }
  if (data.closeSummary) {
    metaHighlights++;
    document.getElementById("close-card").style.display = "";
    document.getElementById("close-summary").textContent = data.closeSummary;
  }
  if (Array.isArray(data.history) && data.history.length) {
    metaHighlights++;
    document.getElementById("history-card").style.display = "";
    document.getElementById("history-list").innerHTML = data.history
      .slice()
      .reverse()
      .map((item) => {
        const stageName = item.stage === "design" ? "技术方案" : item.stage === "plan" ? "实施计划" : "代码验收";
        const verdict = item.verdict === "approved" ? "通过" : "不通过";
        const time = new Date(item.at).toLocaleString();
        return (
          '<div class="history-item ' +
          esc(item.verdict) +
          '">' +
          '<div class="history-meta">' +
          esc(stageName) +
          " · 第 " +
          item.round +
          " 轮 · " +
          verdict +
          " (" +
          esc(time) +
          ")</div>" +
          (item.reason ? '<div class="history-reason">' + esc(item.reason) + "</div>" : "") +
          "</div>"
        );
      })
      .join("");
  }
  if (metaHighlights > 0) {
    const metaBadge = document.getElementById("meta-badge");
    metaBadge.textContent = String(metaHighlights);
    metaBadge.style.display = "";
  }

  if (data.stage === "plan" && data.allowStrict) {
    document.getElementById("btn-strict").style.display = "";
    document.getElementById("dock-hint").textContent = "路径拦截仅覆盖文件工具，Bash 仍开放";
    document.getElementById("btn-approve").textContent = "按原范围执行";
  }
  if (data.stage === "design") {
    document.getElementById("btn-approve").textContent = "确认方案并编写实施计划";
    if (data.allowDesignOnly) {
      document.getElementById("btn-design-only").style.display = "";
      document.getElementById("dock-hint").textContent = "确认本次设计后停止，不编写计划、不授权实施。";
    }
  }
  if (data.stage === "acceptance") {
    document.getElementById("btn-reject").textContent = "✗ 提出修改意见（原地补修）";
    document.getElementById("btn-approve").textContent = data.hasCloseConflicts ? "继续处理归档冲突" : "✓ 验收通过并结项";
    document.getElementById("dock-hint").textContent = data.hasCloseConflicts
      ? "结项前需返回 Pi 处理归档冲突，确认最终动作后才写入。"
      : "可仅通过代码验收，暂不归档。";
    if (data.allowCodeOnlyApprove) {
      document.getElementById("btn-approve-code").style.display = "";
    }
  }

  // Sidebar tabs
  const asideTabToc = document.getElementById("aside-tab-toc");
  const asideTabMeta = document.getElementById("aside-tab-meta");
  const asidePanelToc = document.getElementById("aside-panel-toc");
  const asidePanelMeta = document.getElementById("aside-panel-meta");
  const switchSidebar = (tab) => {
    const isToc = tab === "toc";
    asideTabToc.classList.toggle("active", isToc);
    asideTabMeta.classList.toggle("active", !isToc);
    asideTabToc.setAttribute("aria-selected", String(isToc));
    asideTabMeta.setAttribute("aria-selected", String(!isToc));
    asidePanelToc.style.display = isToc ? "" : "none";
    asidePanelMeta.style.display = isToc ? "none" : "";
  };
  asideTabToc.addEventListener("click", () => switchSidebar("toc"));
  asideTabMeta.addEventListener("click", () => switchSidebar("meta"));

  // Lightweight, safe Markdown renderer (HTML escaped first)
  function renderInline(raw) {
    let s = esc(raw);
    const codeSlots = [];
    s = s.replace(/`([^`]+)`/g, (_, code) => {
      const idx = codeSlots.length;
      codeSlots.push("<code>" + code + "</code>");
      return "\u0000CODE" + idx + "\u0000";
    });
    s = s.replace(/\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]/g, (_, target, label) => {
      const display = (label || target.split("/").pop() || target).trim();
      return '<span class="wiki-link" title="' + target.trim() + '">' + display + "</span>";
    });
    s = s.replace(
      /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    s = s.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
    s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeSlots[Number(i)] || "");
    return s;
  }

  function renderMarkdown(md) {
    const lines = String(md || "").replace(/\r\n/g, "\n").split("\n");
    const out = [];
    const toc = [];
    let i = 0;
    let headingSeq = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block
      const fence = /^\s*```([^\s`]*)(.*)$/.exec(line);
      if (fence) {
        const lang = (fence[1] || "").trim().toLowerCase();
        const codeLines = [];
        i++;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        i++;
        const codeText = codeLines.join("\n");
        if (lang === "mermaid") {
          out.push(
            '<div class="mermaid-block">' +
              '<div class="mermaid-toolbar"><span>Mermaid 图表</span><div class="mermaid-actions">' +
              '<button type="button" class="ghost sm mermaid-zoom-out" title="缩小">−</button>' +
              '<span class="zoom-label mermaid-zoom-val">100%</span>' +
              '<button type="button" class="ghost sm mermaid-zoom-in" title="放大">+</button>' +
              '<button type="button" class="ghost sm mermaid-zoom-actual" title="原始大小 100%">1:1</button>' +
              '<button type="button" class="ghost sm mermaid-zoom-fit" title="适配容器宽度">适配</button>' +
              '<button type="button" class="ghost sm mermaid-fullscreen" title="全屏查看">全屏</button>' +
              '<button type="button" class="ghost sm mermaid-toggle-src">源码</button>' +
              "</div></div>" +
              '<div class="mermaid-canvas"><div class="mermaid-loading">图表渲染中...</div></div>' +
              '<pre class="mermaid-source" style="display:none"><code class="language-mermaid">' +
              esc(codeText) +
              "</code></pre>" +
              "</div>"
          );
        } else {
          const cls = lang ? ' class="language-' + esc(lang) + '"' : "";
          const langLabel = lang ? esc(lang) : "text";
          out.push(
            '<div class="code-block">' +
              '<div class="code-header"><span class="code-lang">' +
              langLabel +
              '</span><button type="button" class="ghost sm copy-code-btn">复制</button></div>' +
              "<pre><code" +
              cls +
              ">" +
              esc(codeText) +
              "</code></pre></div>"
          );
        }
        continue;
      }

      // Blank line
      if (!line.trim()) {
        i++;
        continue;
      }

      // Horizontal rule
      if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        out.push("<hr />");
        i++;
        continue;
      }

      // Heading
      const heading = /^(#{1,6})\s+(.+)$/.exec(line);
      if (heading) {
        const level = heading[1].length;
        const text = heading[2].trim();
        const id = "sec-" + ++headingSeq;
        if (level <= 3) toc.push({ level, id, text });
        out.push(
          "<h" +
            level +
            ' id="' +
            id +
            '"><span>' +
            renderInline(text) +
            "</span>" +
            '<button type="button" class="annotate-btn" data-section="' +
            esc(text) +
            '">+ 批注</button>' +
            "</h" +
            level +
            ">"
        );
        i++;
        continue;
      }

      // Table
      if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const parseRow = (row) =>
          row
            .trim()
            .replace(/^\|/, "")
            .replace(/\|$/, "")
            .split("|")
            .map((c) => c.trim());
        const headers = parseRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          rows.push(parseRow(lines[i]));
          i++;
        }
        out.push(
          "<table><thead><tr>" +
            headers.map((h) => "<th>" + renderInline(h) + "</th>").join("") +
            "</tr></thead><tbody>" +
            rows
              .map(
                (r) =>
                  "<tr>" + headers.map((_, idx) => "<td>" + renderInline(r[idx] || "") + "</td>").join("") + "</tr>"
              )
              .join("") +
            "</tbody></table>"
        );
        continue;
      }

      // Blockquote
      if (/^\s*>/.test(line)) {
        const bq = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          bq.push(lines[i].replace(/^\s*>\s?/, ""));
          i++;
        }
        out.push("<blockquote><p>" + bq.map(renderInline).join("<br />") + "</p></blockquote>");
        continue;
      }

      // Unordered list (supports task list & 2-level nesting)
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        let isTaskList = false;
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          const indent = (lines[i].match(/^(\s*)/) || ["", ""])[1].length;
          const content = lines[i].replace(/^\s*[-*+]\s+/, "");
          const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(content);
          if (taskMatch) {
            isTaskList = true;
            const checked = taskMatch[1].toLowerCase() === "x";
            items.push({
              indent,
              html:
                '<li class="task-item"><span class="task-box' +
                (checked ? " checked" : "") +
                '">' +
                (checked ? "✓" : "") +
                "</span><span>" +
                renderInline(taskMatch[2]) +
                "</span></li>",
            });
          } else {
            items.push({ indent, html: "<li>" + renderInline(content) + "</li>" });
          }
          i++;
        }
        const baseIndent = items[0] ? items[0].indent : 0;
        const listParts = [];
        let subOpen = false;
        for (const it of items) {
          if (it.indent > baseIndent + 1) {
            if (!subOpen) {
              listParts.push("<ul>");
              subOpen = true;
            }
            listParts.push(it.html);
          } else {
            if (subOpen) {
              listParts.push("</ul>");
              subOpen = false;
            }
            listParts.push(it.html);
          }
        }
        if (subOpen) listParts.push("</ul>");
        out.push("<ul" + (isTaskList ? ' class="task-list"' : "") + ">" + listParts.join("") + "</ul>");
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push("<li>" + renderInline(lines[i].replace(/^\s*\d+\.\s+/, "")) + "</li>");
          i++;
        }
        out.push("<ol>" + items.join("") + "</ol>");
        continue;
      }

      // Paragraph
      const para = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,6}\s+|\s*```|\s*>|\s*[-*+]\s+|\s*\d+\.\s+|\s*(?:-{3,}|\*{3,}|_{3,})\s*$)/.test(lines[i])
      ) {
        para.push(lines[i]);
        i++;
      }
      out.push("<p>" + para.map(renderInline).join("<br />") + "</p>");
    }
    return { html: out.join("\n"), toc };
  }

  const docRendered = document.getElementById("doc-rendered");
  const rendered = renderMarkdown(data.markdown);
  docRendered.innerHTML = rendered.html || "<p><em>（文档暂无正文）</em></p>";
  document.getElementById("doc-raw").textContent = data.markdown || "";

  // Code block copy buttons
  docRendered.addEventListener("click", async (ev) => {
    const copyBtn = ev.target.closest(".copy-code-btn");
    if (copyBtn) {
      const code = copyBtn.closest(".code-block")?.querySelector("pre code")?.textContent || "";
      try {
        await navigator.clipboard.writeText(code);
        copyBtn.textContent = "已复制";
        setTimeout(() => {
          copyBtn.textContent = "复制";
        }, 1400);
      } catch {
        copyBtn.textContent = "失败";
      }
      return;
    }
    const annBtn = ev.target.closest(".annotate-btn");
    if (annBtn) {
      const sec = annBtn.getAttribute("data-section");
      appendFeedback("【" + sec + "】");
    }
  });

  // TOC & ScrollSpy
  const tocList = document.getElementById("toc-list");
  if (rendered.toc.length) {
    document.getElementById("toc-count").textContent = rendered.toc.length + " 节";
    tocList.innerHTML = rendered.toc
      .map(
        (h) =>
          '<li class="lvl-' +
          h.level +
          '"><a href="#' +
          h.id +
          '" data-target="' +
          h.id +
          '">' +
          esc(h.text) +
          "</a></li>"
      )
      .join("");
  } else {
    document.getElementById("toc-empty").style.display = "";
    switchSidebar("meta");
  }

  const progressEl = document.getElementById("reading-progress");
  const backTopBtn = document.getElementById("btn-back-top");
  const tocLinks = Array.from(tocList.querySelectorAll("a[data-target]"));
  const headingEls = tocLinks.map((a) => document.getElementById(a.getAttribute("data-target"))).filter(Boolean);

  const onScroll = () => {
    const scrollTop = window.scrollY || document.documentElement.scrollTop;
    const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    progressEl.style.width = Math.min(100, Math.round((scrollTop / maxScroll) * 100)) + "%";
    backTopBtn.classList.toggle("visible", scrollTop > 360);

    if (headingEls.length) {
      let currentId = headingEls[0].id;
      for (const el of headingEls) {
        if (el.getBoundingClientRect().top <= 110) {
          currentId = el.id;
        } else {
          break;
        }
      }
      for (const a of tocLinks) {
        a.classList.toggle("active", a.getAttribute("data-target") === currentId);
      }
    }
  };
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();
  backTopBtn.addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));

  // Mermaid rendering + aspect-ratio-safe zoom + drag-to-pan + fullscreen modal
  const MERMAID_FONT_FAMILY =
    '-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
  const MERMAID_MIN_READABLE_INLINE = 0.75;
  const MERMAID_MIN_READABLE_MODAL = 0.85;
  const modal = document.getElementById("mermaid-modal");
  const modalBody = document.getElementById("mermaid-modal-body");
  const modalZoomLabel = document.getElementById("modal-zoom-label");
  let modalState = null;
  let activeModalCtrl = null;
  let modalSeq = 0;
  let mermaidRenderSeq = 0;

  function parseNumericAttr(val) {
    if (!val || /%/.test(String(val))) return 0;
    const n = parseFloat(String(val));
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function measureAndNormalizeSvg(svg) {
    let natW = 0;
    let natH = 0;
    const vbAttr = svg.getAttribute("viewBox");
    if (vbAttr) {
      const parts = vbAttr
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        natW = parts[2];
        natH = parts[3];
      }
    }
    if (!natW || !natH) {
      natW = parseNumericAttr(svg.getAttribute("width"));
      natH = parseNumericAttr(svg.getAttribute("height"));
    }
    if ((!natW || !natH) && typeof svg.getBBox === "function") {
      try {
        const bbox = svg.getBBox();
        if (bbox && bbox.width > 0 && bbox.height > 0) {
          natW = bbox.width;
          natH = bbox.height;
        }
      } catch {
        /* ignore getBBox errors on hidden nodes */
      }
    }
    if (!natW || !natH) {
      const rect = svg.getBoundingClientRect();
      natW = rect.width > 0 ? rect.width : 640;
      natH = rect.height > 0 ? rect.height : 360;
    }
    if (!vbAttr) {
      svg.setAttribute("viewBox", "0 0 " + natW + " " + natH);
    }
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.removeAttribute("width");
    svg.removeAttribute("height");
    svg.style.maxWidth = "none";
    svg.style.display = "block";
    svg.dataset.natW = String(natW);
    svg.dataset.natH = String(natH);
    return { natW, natH };
  }

  function updatePannableState(container) {
    const canPan =
      container.scrollWidth > container.clientWidth + 2 || container.scrollHeight > container.clientHeight + 2;
    container.classList.toggle("is-pannable", canPan);
  }

  function applySvgScale(container, svg, natW, natH, _oldScale, nextScale, focal) {
    const nextW = Math.max(1, Math.round(natW * nextScale));
    const nextH = Math.max(1, Math.round(natH * nextScale));

    let anchorX = container.clientWidth / 2;
    let anchorY = container.clientHeight / 2;
    const containerRect = container.getBoundingClientRect();
    if (focal && typeof focal.clientX === "number" && typeof focal.clientY === "number") {
      anchorX = Math.max(0, Math.min(container.clientWidth, focal.clientX - containerRect.left));
      anchorY = Math.max(0, Math.min(container.clientHeight, focal.clientY - containerRect.top));
    }

    let ratioX = 0.5;
    let ratioY = 0.5;
    if (focal !== null) {
      const beforeRect = svg.getBoundingClientRect();
      if (beforeRect.width > 0 && beforeRect.height > 0) {
        ratioX = (anchorX - (beforeRect.left - containerRect.left)) / beforeRect.width;
        ratioY = (anchorY - (beforeRect.top - containerRect.top)) / beforeRect.height;
      }
    }

    svg.style.width = nextW + "px";
    svg.style.height = nextH + "px";
    svg.style.maxWidth = "none";

    if (focal !== null) {
      const afterRect = svg.getBoundingClientRect();
      const contentSvgLeft = afterRect.left - containerRect.left + container.scrollLeft;
      const contentSvgTop = afterRect.top - containerRect.top + container.scrollTop;
      container.scrollLeft = Math.max(0, contentSvgLeft + ratioX * nextW - anchorX);
      container.scrollTop = Math.max(0, contentSvgTop + ratioY * nextH - anchorY);
    }
    updatePannableState(container);
  }

  function computeInlineFitWidthScale(container, natW) {
    const availW = Math.max(200, container.clientWidth - 36);
    return Math.max(0.2, Math.min(1.5, +(availW / natW).toFixed(3)));
  }

  function computeInlineInitialScale(container, natW) {
    const availW = Math.max(200, container.clientWidth - 36);
    if (natW <= availW) return 1;
    const fitW = availW / natW;
    return Math.max(MERMAID_MIN_READABLE_INLINE, Math.min(1, +fitW.toFixed(3)));
  }

  function computeModalFitScale(container, natW, natH) {
    const availW = Math.max(240, container.clientWidth - 96);
    const availH = Math.max(200, container.clientHeight - 96);
    return Math.max(0.2, Math.min(2.5, +Math.min(availW / natW, availH / natH).toFixed(3)));
  }

  function computeModalFitWidthScale(container, natW) {
    const availW = Math.max(240, container.clientWidth - 96);
    return Math.max(0.2, Math.min(3, +(availW / natW).toFixed(3)));
  }

  function computeModalInitialScale(container, natW, natH) {
    const fitAll = computeModalFitScale(container, natW, natH);
    if (fitAll >= MERMAID_MIN_READABLE_INLINE) {
      return Math.min(fitAll, 1.5);
    }
    return Math.min(1, Math.max(fitAll, MERMAID_MIN_READABLE_MODAL));
  }

  function cloneSvgForModal(svg) {
    let html = svg.outerHTML;
    const oldId = svg.getAttribute("id");
    if (oldId) {
      const newId = "mermaid-modal-svg-" + ++modalSeq;
      const escaped = oldId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      html = html.replace(new RegExp(escaped, "g"), newId);
    }
    return html;
  }

  function attachDragPan(container, alwaysAllow) {
    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let startScrollLeft = 0;
    let startScrollTop = 0;

    container.addEventListener("mousedown", (ev) => {
      if (ev.button !== 0) return;
      if (!alwaysAllow && !container.classList.contains("is-pannable")) return;
      dragging = true;
      moved = false;
      startX = ev.clientX;
      startY = ev.clientY;
      startScrollLeft = container.scrollLeft;
      startScrollTop = container.scrollTop;
      container.classList.add("is-panning");
      ev.preventDefault();
    });

    window.addEventListener("mousemove", (ev) => {
      if (!dragging) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
      container.scrollLeft = startScrollLeft - dx;
      container.scrollTop = startScrollTop - dy;
    });

    window.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      container.classList.remove("is-panning");
      if (moved) {
        container.dataset.justDragged = "1";
        setTimeout(() => {
          delete container.dataset.justDragged;
        }, 60);
      }
    });
  }

  function setModalScale(next, focal) {
    if (!modalState) return;
    const clamped = Math.max(0.2, Math.min(5, +next.toFixed(3)));
    const prev = modalState.scale;
    modalState.scale = clamped;
    applySvgScale(modalBody, modalState.svg, modalState.natW, modalState.natH, prev, clamped, focal);
    modalZoomLabel.textContent = Math.round(clamped * 100) + "%";
  }

  const closeModal = () => {
    modal.style.display = "none";
    modalBody.innerHTML = "";
    modalState = null;
    activeModalCtrl = null;
  };

  attachDragPan(modalBody, true);
  modalBody.addEventListener(
    "wheel",
    (ev) => {
      if (!modalState || !(ev.ctrlKey || ev.metaKey)) return;
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.15 : 1 / 1.15;
      setModalScale(modalState.scale * factor, { clientX: ev.clientX, clientY: ev.clientY });
    },
    { passive: false }
  );

  document.getElementById("modal-zoom-in").addEventListener("click", () => {
    if (modalState) setModalScale(modalState.scale * 1.25);
  });
  document.getElementById("modal-zoom-out").addEventListener("click", () => {
    if (modalState) setModalScale(modalState.scale / 1.25);
  });
  document.getElementById("modal-zoom-actual").addEventListener("click", () => {
    if (modalState) setModalScale(1);
  });
  document.getElementById("modal-zoom-fit-width").addEventListener("click", () => {
    if (!modalState) return;
    const s = computeModalFitWidthScale(modalBody, modalState.natW);
    setModalScale(s, null);
    modalBody.scrollLeft = 0;
    modalBody.scrollTop = 0;
  });
  document.getElementById("modal-zoom-fit").addEventListener("click", () => {
    if (!modalState) return;
    const s = computeModalFitScale(modalBody, modalState.natW, modalState.natH);
    setModalScale(s, null);
    modalBody.scrollLeft = 0;
    modalBody.scrollTop = 0;
  });
  document.getElementById("modal-close").addEventListener("click", closeModal);
  modal.addEventListener("click", (ev) => {
    if (modalBody.dataset.justDragged) return;
    if (ev.target === modal || ev.target === modalBody) closeModal();
  });

  function openMermaidModal(sourceSvg, ctrl) {
    activeModalCtrl = ctrl || null;
    modalBody.innerHTML = '<div class="mermaid-svg-wrap">' + cloneSvgForModal(sourceSvg) + "</div>";
    modal.style.display = "flex";
    const clonedSvg = modalBody.querySelector("svg");
    if (!clonedSvg) return;
    const natW = parseFloat(sourceSvg.dataset.natW || "0");
    const natH = parseFloat(sourceSvg.dataset.natH || "0");
    const dims = natW > 0 && natH > 0 ? { natW, natH } : measureAndNormalizeSvg(clonedSvg);
    clonedSvg.style.maxWidth = "none";
    clonedSvg.style.display = "block";
    const initScale = computeModalInitialScale(modalBody, dims.natW, dims.natH);
    modalState = { svg: clonedSvg, natW: dims.natW, natH: dims.natH, scale: initScale };
    applySvgScale(modalBody, clonedSvg, dims.natW, dims.natH, initScale, initScale, null);
    modalZoomLabel.textContent = Math.round(initScale * 100) + "%";
    modalBody.scrollLeft = 0;
    modalBody.scrollTop = 0;
  }

  const mermaidControllers = [];

  function initMermaidBlockControls(block) {
    const canvas = block.querySelector(".mermaid-canvas");
    const srcPre = block.querySelector(".mermaid-source");
    const srcBtn = block.querySelector(".mermaid-toggle-src");
    const zoomIn = block.querySelector(".mermaid-zoom-in");
    const zoomOut = block.querySelector(".mermaid-zoom-out");
    const zoomActual = block.querySelector(".mermaid-zoom-actual");
    const zoomFit = block.querySelector(".mermaid-zoom-fit");
    const zoomVal = block.querySelector(".mermaid-zoom-val");
    const fsBtn = block.querySelector(".mermaid-fullscreen");

    const ctrl = {
      block,
      canvas,
      srcPre,
      svg: null,
      natW: 0,
      natH: 0,
      scale: 1,
      setScale(next, focal) {
        if (!ctrl.svg || !ctrl.natW || !ctrl.natH) return;
        const clamped = Math.max(0.2, Math.min(4, +next.toFixed(3)));
        const prev = ctrl.scale;
        ctrl.scale = clamped;
        applySvgScale(canvas, ctrl.svg, ctrl.natW, ctrl.natH, prev, clamped, focal);
        if (zoomVal) zoomVal.textContent = Math.round(clamped * 100) + "%";
      },
      mountSvg(svgHtml) {
        canvas.innerHTML = '<div class="mermaid-svg-wrap">' + svgHtml + "</div>";
        const svg = canvas.querySelector("svg");
        if (!svg) return;
        const { natW, natH } = measureAndNormalizeSvg(svg);
        ctrl.svg = svg;
        ctrl.natW = natW;
        ctrl.natH = natH;
        const initScale = computeInlineInitialScale(canvas, natW);
        ctrl.scale = initScale;
        applySvgScale(canvas, svg, natW, natH, initScale, initScale, null);
        if (zoomVal) zoomVal.textContent = Math.round(initScale * 100) + "%";
        canvas.scrollLeft = 0;
        canvas.scrollTop = 0;
      },
    };

    attachDragPan(canvas, false);
    canvas.addEventListener(
      "wheel",
      (ev) => {
        if (!ctrl.svg || !(ev.ctrlKey || ev.metaKey)) return;
        ev.preventDefault();
        const factor = ev.deltaY < 0 ? 1.15 : 1 / 1.15;
        ctrl.setScale(ctrl.scale * factor, { clientX: ev.clientX, clientY: ev.clientY });
      },
      { passive: false }
    );

    zoomIn?.addEventListener("click", () => ctrl.setScale(ctrl.scale * 1.25));
    zoomOut?.addEventListener("click", () => ctrl.setScale(ctrl.scale / 1.25));
    zoomActual?.addEventListener("click", () => ctrl.setScale(1));
    zoomFit?.addEventListener("click", () => {
      if (!ctrl.natW) return;
      ctrl.setScale(computeInlineFitWidthScale(canvas, ctrl.natW), null);
      canvas.scrollLeft = 0;
    });
    fsBtn?.addEventListener("click", () => {
      if (ctrl.svg) openMermaidModal(ctrl.svg, ctrl);
    });
    srcBtn?.addEventListener("click", () => {
      const showSrc = srcPre.style.display === "none";
      srcPre.style.display = showSrc ? "" : "none";
      srcBtn.textContent = showSrc ? "隐藏源码" : "源码";
    });

    mermaidControllers.push(ctrl);
    return ctrl;
  }

  async function renderAllMermaidSvgs() {
    if (!mermaidControllers.length) return;
    if (typeof window.mermaid === "undefined") {
      for (const ctrl of mermaidControllers) {
        if (ctrl.canvas) {
          ctrl.canvas.innerHTML = '<div class="mermaid-error">Mermaid 渲染组件未加载，已展示源码。</div>';
        }
        if (ctrl.srcPre) ctrl.srcPre.style.display = "";
      }
      return;
    }

    window.mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: getEffectiveDark() ? "dark" : "neutral",
      fontFamily: MERMAID_FONT_FAMILY,
      themeVariables: { fontFamily: MERMAID_FONT_FAMILY, fontSize: "14px" },
      flowchart: { useMaxWidth: false, htmlLabels: true },
      sequence: { useMaxWidth: false, wrap: true, mirrorActors: false },
      gantt: { useMaxWidth: false },
      er: { useMaxWidth: false },
      class: { useMaxWidth: false },
      state: { useMaxWidth: false },
      journey: { useMaxWidth: false },
      pie: { useMaxWidth: false },
      gitGraph: { useMaxWidth: false },
      mindmap: { useMaxWidth: false },
      timeline: { useMaxWidth: false },
    });

    for (const ctrl of mermaidControllers) {
      const src = ctrl.srcPre?.textContent?.trim() || "";
      if (!src) {
        if (ctrl.canvas) ctrl.canvas.innerHTML = '<div class="mermaid-error">空的 Mermaid 图表块。</div>';
        continue;
      }
      try {
        const { svg } = await window.mermaid.render("mermaid-svg-" + ++mermaidRenderSeq, src);
        ctrl.mountSvg(svg);
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        if (ctrl.canvas) {
          ctrl.canvas.innerHTML =
            '<div class="mermaid-error">Mermaid 图表渲染失败，已自动展示源码：\n' + esc(msg) + "</div>";
        }
        if (ctrl.srcPre) ctrl.srcPre.style.display = "";
      }
    }
  }

  async function rerenderMermaidDiagrams() {
    await renderAllMermaidSvgs();
    if (modal.style.display !== "none" && activeModalCtrl && activeModalCtrl.svg) {
      openMermaidModal(activeModalCtrl.svg, activeModalCtrl);
    }
  }

  async function renderMermaidDiagrams() {
    const blocks = Array.from(document.querySelectorAll("#doc-rendered .mermaid-block"));
    if (!blocks.length) return;
    for (const block of blocks) {
      initMermaidBlockControls(block);
    }
    await renderAllMermaidSvgs();
  }
  void renderMermaidDiagrams();

  // Git Diff Renderer (with summary, file nav, collapsible cards & line numbers)
  function renderDiffHtml(rawDiff) {
    if (!rawDiff || !rawDiff.trim()) {
      return { html: "<p><em>（当前工作区暂无可展示的 Git Diff）</em></p>", fileCount: 0 };
    }
    const sections = rawDiff.split(/(?=^diff --git )/m).filter((s) => s.trim());
    let totalAdd = 0;
    let totalDel = 0;
    const files = sections.map((sec, idx) => {
      const lines = sec.replace(/\r\n/g, "\n").split("\n");
      const first = lines[0] || "";
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(first);
      const fileLabel = match ? match[2] : first;
      let adds = 0;
      let dels = 0;
      let lineNo = 0;
      const bodyLines = lines
        .slice(1)
        .map((line) => {
          let cls = "";
          let ln = "";
          if (line.startsWith("+") && !line.startsWith("+++")) {
            cls = "add";
            adds++;
            lineNo++;
            ln = String(lineNo);
          } else if (line.startsWith("-") && !line.startsWith("---")) {
            cls = "del";
            dels++;
          } else if (line.startsWith("@@")) {
            cls = "hunk";
            const hunkMatch = /\+(\d+)/.exec(line);
            if (hunkMatch) lineNo = Number(hunkMatch[1]) - 1;
          } else if (!line.startsWith("index ") && !line.startsWith("---") && !line.startsWith("+++")) {
            lineNo++;
            ln = String(lineNo);
          }
          return (
            '<div class="diff-line ' +
            cls +
            '"><span class="diff-ln">' +
            ln +
            '</span><span class="diff-code">' +
            esc(line) +
            "</span></div>"
          );
        })
        .join("");
      totalAdd += adds;
      totalDel += dels;
      return { id: "diff-file-" + idx, fileLabel, adds, dels, bodyLines };
    });

    const summaryBar =
      '<div class="diff-summary-bar">' +
      '<div class="diff-totals"><span>共 ' +
      files.length +
      ' 个变更文件</span><span class="stat-add">+' +
      totalAdd +
      '</span><span class="stat-del">-' +
      totalDel +
      "</span></div>" +
      '<div class="mermaid-actions">' +
      '<button type="button" class="ghost sm" id="diff-expand-all">全部展开</button>' +
      '<button type="button" class="ghost sm" id="diff-collapse-all">全部折叠</button>' +
      "</div></div>";

    const navHtml =
      '<div class="diff-file-nav">' +
      files
        .map(
          (f) =>
            '<a class="diff-nav-chip" href="#' +
            f.id +
            '"><span>' +
            esc(f.fileLabel) +
            '</span><span class="stat-add">+' +
            f.adds +
            '</span><span class="stat-del">-' +
            f.dels +
            "</span></a>"
        )
        .join("") +
      "</div>";

    const cardsHtml = files
      .map(
        (f) =>
          '<div class="diff-file" id="' +
          f.id +
          '">' +
          '<div class="diff-file-header">' +
          '<div class="diff-file-left" data-toggle-diff="' +
          f.id +
          '"><span>▾</span><span class="diff-file-name">' +
          esc(f.fileLabel) +
          "</span></div>" +
          '<div class="diff-file-right">' +
          '<span class="stat-add">+' +
          f.adds +
          '</span><span class="stat-del">-' +
          f.dels +
          "</span>" +
          '<button type="button" class="annotate-btn" style="opacity:1" data-section="' +
          esc(f.fileLabel) +
          '">+ 批注</button>' +
          "</div></div>" +
          '<div class="diff-lines">' +
          f.bodyLines +
          "</div></div>"
      )
      .join("");

    return { html: summaryBar + navHtml + cardsHtml, fileCount: files.length };
  }

  let showingRaw = false;
  if (data.stage === "acceptance" && typeof data.diffText === "string") {
    const viewTabs = document.getElementById("view-tabs");
    const tabDoc = document.getElementById("tab-doc");
    const tabDiff = document.getElementById("tab-diff");
    const diffEl = document.getElementById("diff-rendered");
    const diffCountBadge = document.getElementById("diff-count-badge");
    viewTabs.style.display = "";
    const diffResult = renderDiffHtml(data.diffText);
    diffEl.innerHTML = diffResult.html;
    if (diffResult.fileCount > 0) {
      diffCountBadge.textContent = String(diffResult.fileCount);
      diffCountBadge.style.display = "";
    }
    diffEl.addEventListener("click", (ev) => {
      const btn = ev.target.closest(".annotate-btn");
      if (btn) {
        appendFeedback("【" + btn.getAttribute("data-section") + "】");
        return;
      }
      const toggle = ev.target.closest("[data-toggle-diff]");
      if (toggle) {
        const card = document.getElementById(toggle.getAttribute("data-toggle-diff"));
        if (card) card.classList.toggle("collapsed");
        return;
      }
      if (ev.target.id === "diff-expand-all") {
        diffEl.querySelectorAll(".diff-file").forEach((c) => c.classList.remove("collapsed"));
      } else if (ev.target.id === "diff-collapse-all") {
        diffEl.querySelectorAll(".diff-file").forEach((c) => c.classList.add("collapsed"));
      }
    });
    const switchTab = (mode) => {
      const isDiff = mode === "diff";
      tabDoc.classList.toggle("active", !isDiff);
      tabDiff.classList.toggle("active", isDiff);
      docRendered.style.display = isDiff || showingRaw ? "none" : "";
      document.getElementById("doc-raw").style.display = !isDiff && showingRaw ? "" : "none";
      diffEl.style.display = isDiff ? "" : "none";
      document.getElementById("toggle-raw").style.display = isDiff ? "none" : "";
    };
    tabDoc.addEventListener("click", () => switchTab("doc"));
    tabDiff.addEventListener("click", () => switchTab("diff"));
  }

  document.getElementById("toggle-raw").addEventListener("click", (ev) => {
    showingRaw = !showingRaw;
    docRendered.style.display = showingRaw ? "none" : "";
    document.getElementById("doc-raw").style.display = showingRaw ? "" : "none";
    ev.target.classList.toggle("active", showingRaw);
    ev.target.textContent = showingRaw ? "渲染" : "原文";
  });

  document.getElementById("copy-path").addEventListener("click", async (ev) => {
    try {
      await navigator.clipboard.writeText(data.docPath);
      ev.target.textContent = "已复制";
      setTimeout(() => {
        ev.target.textContent = "复制路径";
      }, 1500);
    } catch {
      ev.target.textContent = "复制失败";
    }
  });

  // Review Dock drawer & feedback helpers
  const feedback = document.getElementById("feedback");
  const hint = document.getElementById("dock-hint");
  const drawer = document.getElementById("dock-drawer");
  const toggleDrawerBtn = document.getElementById("btn-toggle-drawer");
  const collapseDrawerBtn = document.getElementById("btn-collapse-drawer");
  const noteCountBadge = document.getElementById("note-count-badge");
  const dockNotePill = document.getElementById("dock-note-pill");

  const setDrawerOpen = (open) => {
    drawer.style.display = open ? "" : "none";
    document.body.classList.toggle("drawer-open", open);
    toggleDrawerBtn.classList.toggle("active", open);
  };

  const syncFeedbackStats = () => {
    const lines = feedback.value
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const count = lines.length;
    if (count > 0) {
      noteCountBadge.textContent = count + " 条";
      noteCountBadge.style.display = "";
      dockNotePill.textContent = String(count);
      dockNotePill.style.display = "";
    } else {
      noteCountBadge.style.display = "none";
      dockNotePill.style.display = "none";
    }
  };

  function appendFeedback(text) {
    setDrawerOpen(true);
    const prefix = feedback.value.trim() ? "\n" : "";
    feedback.value += prefix + text;
    syncFeedbackStats();
    feedback.focus();
  }

  toggleDrawerBtn.addEventListener("click", () => {
    const next = drawer.style.display === "none";
    setDrawerOpen(next);
    if (next) feedback.focus();
  });
  collapseDrawerBtn.addEventListener("click", () => setDrawerOpen(false));
  feedback.addEventListener("input", syncFeedbackStats);

  document.getElementById("drawer-chips").addEventListener("click", (ev) => {
    const chip = ev.target.closest(".chip-btn");
    if (!chip) return;
    appendFeedback("- " + chip.getAttribute("data-chip"));
  });

  // Selection popover for quoting text
  const selPopover = document.getElementById("selection-popover");
  let pendingQuote = "";
  const hideSelectionPopover = () => {
    selPopover.style.display = "none";
    pendingQuote = "";
  };
  document.addEventListener("mouseup", (ev) => {
    if (ev.target === selPopover) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      hideSelectionPopover();
      return;
    }
    const text = sel.toString().trim().replace(/\s+/g, " ");
    if (!text || text.length < 2) {
      hideSelectionPopover();
      return;
    }
    const anchor = sel.anchorNode;
    if (!anchor || !docRendered.contains(anchor.nodeType === 1 ? anchor : anchor.parentElement)) {
      hideSelectionPopover();
      return;
    }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (!rect.width && !rect.height) {
      hideSelectionPopover();
      return;
    }
    pendingQuote = text.length > 80 ? text.slice(0, 80) + "…" : text;
    selPopover.style.left = Math.max(80, Math.min(window.innerWidth - 80, rect.left + rect.width / 2)) + "px";
    selPopover.style.top = Math.max(48, rect.top - 8) + "px";
    selPopover.style.display = "";
  });
  selPopover.addEventListener("click", () => {
    if (pendingQuote) {
      appendFeedback("> 引用：「" + pendingQuote + "」\n");
    }
    window.getSelection()?.removeAllRanges();
    hideSelectionPopover();
  });
  window.addEventListener("scroll", hideSelectionPopover, { passive: true });

  // Keyboard shortcuts
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (modal.style.display !== "none") {
        closeModal();
      } else if (drawer.style.display !== "none") {
        setDrawerOpen(false);
      }
      return;
    }
    if (modal.style.display !== "none" && modalState && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      if (ev.key === "+" || ev.key === "=") {
        ev.preventDefault();
        setModalScale(modalState.scale * 1.25);
      } else if (ev.key === "-") {
        ev.preventDefault();
        setModalScale(modalState.scale / 1.25);
      } else if (ev.key === "1") {
        ev.preventDefault();
        setModalScale(1);
      } else if (ev.key === "0") {
        ev.preventDefault();
        const s = computeModalFitScale(modalBody, modalState.natW, modalState.natH);
        setModalScale(s, null);
        modalBody.scrollLeft = 0;
        modalBody.scrollTop = 0;
      }
    }
  });

  // Submission
  let submitted = false;
  async function submit(verdict) {
    if (submitted) return;
    const reason = feedback.value.trim();
    feedback.classList.remove("error");
    hint.classList.remove("error");
    if (verdict === "rejected" && !reason) {
      setDrawerOpen(true);
      feedback.classList.add("error");
      hint.classList.add("error");
      hint.textContent = "审核不通过时必须填写不通过原因，便于准确修改。";
      feedback.focus();
      return;
    }
    const buttons = document.querySelectorAll(".btn");
    buttons.forEach((b) => (b.disabled = true));
    try {
      const res = await fetch("/api/decision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: data.token, verdict, reason }),
      });
      const body = await res.json();
      if (!res.ok) {
        hint.classList.add("error");
        hint.textContent = body.error || "提交失败，请重试。";
        buttons.forEach((b) => (b.disabled = false));
        return;
      }
      submitted = true;
      setDrawerOpen(false);
      document.getElementById("review-form").style.display = "none";
      const banner = document.getElementById("result-banner");
      banner.className = "result-banner " + verdict;
      banner.textContent =
        verdict === "approved_strict" ? "已提交：禁用 Bash 并确认执行。" :
        verdict === "design_only" ? "设计已确认，未实施。" : verdict === "approved"
          ? data.hasCloseConflicts
            ? "请返回 Pi 处理归档冲突并确认最终动作，尚未结项。"
            : "✓ 已提交：审核通过。结果已回传至 Pi，将进入下一阶段（现在可关闭此页面）。"
          : verdict === "approved_code_only"
            ? "✓ 已提交：通过代码验收（暂不归档）。结果已回传至 Pi（现在可关闭此页面）。"
            : verdict === "rejected"
              ? "✗ 已提交：修改意见已回传至 Pi，将按意见处理（现在可关闭此页面）。"
              : "已暂缓审核，保持只读状态（现在可关闭此页面）。";
    } catch {
      hint.classList.add("error");
      hint.textContent = "无法连接 Pi 审核服务，可能已取消或超时。";
      buttons.forEach((b) => (b.disabled = false));
    }
  }

  document.getElementById("btn-strict").addEventListener("click", () => submit("approved_strict"));
  document.getElementById("btn-design-only").addEventListener("click", () => submit("design_only"));
  document.getElementById("btn-approve").addEventListener("click", () => submit("approved"));
  document.getElementById("btn-approve-code").addEventListener("click", () => submit("approved_code_only"));
  document.getElementById("btn-reject").addEventListener("click", () => submit("rejected"));
  document.getElementById("btn-cancel").addEventListener("click", () => submit("cancelled"));
})();
