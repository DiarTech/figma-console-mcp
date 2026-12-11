// ============================================================================
// Bridge Plus — main-thread extension.
//
// Appended after the upstream Desktop Bridge code.js by bridge-plus/build.mjs.
// It never touches the upstream handlers: it listens with figma.ui.on('message')
// next to the upstream figma.ui.onmessage, and only answers BP_* messages,
// which the upstream if/else chain ignores.
//
// Long scans yield to Figma every BP_CHUNK nodes, so the editor stays responsive
// and a scan can be cancelled between chunks.
// ============================================================================
(function () {
  var BP_CHUNK = 400;
  var BP_STORAGE_PREFIX = 'bridgePlus:';
  var bpCancelled = {};

  function bpReply(msg, payload) {
    var out = { type: msg.type + '_RESULT', requestId: msg.requestId };
    for (var k in payload) {
      if (Object.prototype.hasOwnProperty.call(payload, k)) out[k] = payload[k];
    }
    figma.ui.postMessage(out);
  }

  function bpYield() {
    return new Promise(function (resolve) { setTimeout(resolve, 0); });
  }

  function bpErr(e) {
    return e && e.message ? e.message : String(e);
  }

  async function bpScopeRoots(scope) {
    if (scope === 'file') {
      await figma.loadAllPagesAsync();
      return figma.root.children.slice();
    }
    return [figma.currentPage];
  }

  function bpHasUnboundSolidFill(node) {
    if (!('fills' in node)) return false;
    var fills = node.fills;
    if (fills === figma.mixed || !fills || !fills.length) return false;
    if ('fillStyleId' in node && node.fillStyleId && node.fillStyleId !== figma.mixed) return false;
    for (var i = 0; i < fills.length; i++) {
      var f = fills[i];
      if (f.type !== 'SOLID' || f.visible === false) continue;
      var bound = f.boundVariables && f.boundVariables.color;
      if (!bound) return true;
    }
    return false;
  }

  function bpPageOf(node) {
    var n = node;
    while (n && n.type !== 'PAGE') n = n.parent;
    return n;
  }

  async function bpWalk(roots, jobId, visit) {
    var count = 0;
    for (var r = 0; r < roots.length; r++) {
      var stack = [roots[r]];
      while (stack.length) {
        var node = stack.pop();
        visit(node);
        count++;
        if ('children' in node) {
          for (var c = node.children.length - 1; c >= 0; c--) stack.push(node.children[c]);
        }
        if (count % BP_CHUNK === 0) {
          await bpYield();
          if (jobId && bpCancelled[jobId]) throw new Error('cancelled');
        }
      }
    }
    return count;
  }

  async function bpStats(msg) {
    var scope = msg.scope === 'file' ? 'file' : 'page';
    var roots = await bpScopeRoots(scope);
    var components = 0;
    var componentSets = 0;
    var instances = 0;
    var texts = 0;
    var unbound = [];
    var unboundCount = 0;
    var nodes = await bpWalk(roots, msg.requestId, function (node) {
      if (node.type === 'COMPONENT') components++;
      else if (node.type === 'COMPONENT_SET') componentSets++;
      else if (node.type === 'INSTANCE') instances++;
      else if (node.type === 'TEXT') texts++;
      if (node.type !== 'PAGE' && bpHasUnboundSolidFill(node)) {
        unboundCount++;
        if (unbound.length < 50) unbound.push({ id: node.id, name: node.name, type: node.type });
      }
    });

    var collections = await figma.variables.getLocalVariableCollectionsAsync();
    var variables = await figma.variables.getLocalVariablesAsync();
    var paintStyles = await figma.getLocalPaintStylesAsync();
    var textStyles = await figma.getLocalTextStylesAsync();
    var effectStyles = await figma.getLocalEffectStylesAsync();

    return {
      scope: scope,
      pageName: figma.currentPage.name,
      nodes: nodes,
      components: components,
      componentSets: componentSets,
      instances: instances,
      texts: texts,
      collections: collections.length,
      variables: variables.length,
      paintStyles: paintStyles.length,
      textStyles: textStyles.length,
      effectStyles: effectStyles.length,
      unboundFills: unboundCount,
      unboundSample: unbound
    };
  }

  async function bpFindText(msg) {
    var scope = msg.scope === 'file' ? 'file' : 'page';
    var terms = (msg.terms || []).filter(function (t) { return t && String(t).trim(); });
    var needles = terms.map(function (t) { return String(t).toLowerCase(); });
    var results = terms.map(function (t) { return { term: t, count: 0, nodes: [] }; });
    if (!terms.length) return { scope: scope, results: results };
    var roots = await bpScopeRoots(scope);
    await bpWalk(roots, msg.requestId, function (node) {
      if (node.type !== 'TEXT') return;
      var text = node.characters.toLowerCase();
      for (var i = 0; i < needles.length; i++) {
        if (text.indexOf(needles[i]) === -1) continue;
        var res = results[i];
        res.count++;
        if (res.nodes.length < 30) {
          var page = bpPageOf(node);
          res.nodes.push({
            id: node.id,
            name: node.name,
            page: page ? page.name : '',
            preview: node.characters.slice(0, 80)
          });
        }
      }
    });
    return { scope: scope, results: results };
  }

  async function bpFocus(msg) {
    var node = await figma.getNodeByIdAsync(msg.nodeId);
    if (!node) throw new Error('Node not found');
    var page = bpPageOf(node);
    if (page && page !== figma.currentPage) await figma.setCurrentPageAsync(page);
    figma.currentPage.selection = [node];
    figma.viewport.scrollAndZoomIntoView([node]);
    return { ok: true };
  }

  figma.ui.on('message', async function (msg) {
    if (!msg || typeof msg.type !== 'string' || msg.type.indexOf('BP_') !== 0) return;
    try {
      switch (msg.type) {
        case 'BP_PING':
          bpReply(msg, { t: Date.now() });
          return;
        case 'BP_RESIZE':
          figma.ui.resize(Math.max(200, Math.round(msg.width)), Math.max(36, Math.round(msg.height)));
          return;
        case 'BP_STORAGE_GET': {
          var value = await figma.clientStorage.getAsync(BP_STORAGE_PREFIX + msg.key);
          bpReply(msg, { success: true, value: value === undefined ? null : value });
          return;
        }
        case 'BP_STORAGE_SET':
          await figma.clientStorage.setAsync(BP_STORAGE_PREFIX + msg.key, msg.value);
          bpReply(msg, { success: true });
          return;
        case 'BP_STATS':
          bpReply(msg, { success: true, data: await bpStats(msg) });
          return;
        case 'BP_FIND_TEXT':
          bpReply(msg, { success: true, data: await bpFindText(msg) });
          return;
        case 'BP_CANCEL':
          bpCancelled[msg.jobId] = true;
          return;
        case 'BP_FOCUS':
          bpReply(msg, { success: true, data: await bpFocus(msg) });
          return;
        case 'BP_NOTIFY':
          figma.notify(String(msg.text || ''), { timeout: msg.timeout || 3000 });
          return;
        case 'BP_CLOSE':
          figma.closePlugin(msg.text ? String(msg.text) : undefined);
          return;
      }
    } catch (e) {
      bpReply(msg, { success: false, error: bpErr(e) });
    } finally {
      if (msg.requestId) delete bpCancelled[msg.requestId];
    }
  });
})();
