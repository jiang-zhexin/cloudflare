import type {
  ConversationTreeBranch,
  ConversationTreeNode,
  ConversationTreeSnapshot,
} from "@/shared/protocol.ts";

export interface TreeRenderOptions {
  readonly tree: ConversationTreeSnapshot;
  readonly activeConversationId: number | null;
  readonly query: string;
}

interface BranchAttachMap {
  readonly byNodeKey: Map<string, ConversationTreeBranch[]>;
  readonly unattachedChildren: Map<number, ConversationTreeBranch[]>;
}

function branchDisplayName(branch: ConversationTreeBranch, isRoot: boolean): string {
  if (branch.title?.trim()) return branch.title.trim();
  if (isRoot) return "主分支";
  const firstNode = branch.nodes[0];
  if (firstNode) {
    const snippet = firstNode.preview.trim();
    if (snippet.length > 0) {
      return snippet.length > 26 ? `${snippet.slice(0, 25)}…` : snippet;
    }
  }
  return `分支 #${branch.id}`;
}

function buildActivePath(
  tree: ConversationTreeSnapshot,
  activeConversationId: number | null,
): {
  readonly branchIds: ReadonlySet<number>;
  readonly cutoffByBranchId: ReadonlyMap<number, number>;
} {
  const branchIds = new Set<number>();
  const cutoffByBranchId = new Map<number, number>();
  if (activeConversationId === null) return { branchIds, cutoffByBranchId };

  const byId = new Map<number, ConversationTreeBranch>();
  for (const branch of tree.branches) byId.set(branch.id, branch);

  let current = byId.get(activeConversationId);
  let childCutoff: number | undefined;
  while (current !== undefined && !branchIds.has(current.id)) {
    branchIds.add(current.id);
    if (childCutoff !== undefined) {
      cutoffByBranchId.set(current.id, childCutoff);
    }
    if (current.parent === undefined) break;
    childCutoff = current.parent.at;
    current = byId.get(current.parent.conversationId);
  }
  return { branchIds, cutoffByBranchId };
}

function buildAttachments(tree: ConversationTreeSnapshot): BranchAttachMap {
  const byId = new Map<number, ConversationTreeBranch>();
  for (const branch of tree.branches) byId.set(branch.id, branch);

  const byNodeKey = new Map<string, ConversationTreeBranch[]>();
  const unattachedChildren = new Map<number, ConversationTreeBranch[]>();

  for (const branch of tree.branches) {
    if (branch.id === tree.rootId || branch.parent === undefined) continue;
    const parent = byId.get(branch.parent.conversationId);
    if (parent === undefined) continue;

    let matchedNode: ConversationTreeNode | undefined;
    for (const node of parent.nodes) {
      if (branch.parent.at >= node.entryId && branch.parent.at <= node.forkAtEntryId) {
        matchedNode = node;
        break;
      }
    }
    // Fallback: attach to the nearest earlier node in the parent if parent.at fell between turns.
    if (matchedNode === undefined) {
      for (let i = parent.nodes.length - 1; i >= 0; i--) {
        const candidate = parent.nodes[i];
        if (candidate !== undefined && candidate.entryId <= branch.parent.at) {
          matchedNode = candidate;
          break;
        }
      }
    }

    if (matchedNode !== undefined) {
      const key = `${parent.id}:${matchedNode.id}`;
      const list = byNodeKey.get(key);
      if (list) list.push(branch);
      else byNodeKey.set(key, [branch]);
    } else {
      const list = unattachedChildren.get(parent.id);
      if (list) list.push(branch);
      else unattachedChildren.set(parent.id, [branch]);
    }
  }

  return { byNodeKey, unattachedChildren };
}

function nodeMatchesQuery(node: ConversationTreeNode, queryLower: string): boolean {
  if (queryLower.length === 0) return true;
  if (node.preview.toLowerCase().includes(queryLower)) return true;
  if (node.replyPreview?.toLowerCase().includes(queryLower)) return true;
  if (node.speaker.toLowerCase().includes(queryLower)) return true;
  return false;
}

function branchSubtreeMatches(
  branch: ConversationTreeBranch,
  attachments: BranchAttachMap,
  queryLower: string,
  isRoot: boolean,
  memo: Map<number, boolean>,
): boolean {
  const cached = memo.get(branch.id);
  if (cached !== undefined) return cached;
  if (queryLower.length === 0) {
    memo.set(branch.id, true);
    return true;
  }

  let matched = branchDisplayName(branch, isRoot).toLowerCase().includes(queryLower);
  if (!matched) {
    for (const node of branch.nodes) {
      if (nodeMatchesQuery(node, queryLower)) {
        matched = true;
        break;
      }
    }
  }

  if (!matched) {
    for (const node of branch.nodes) {
      const children = attachments.byNodeKey.get(`${branch.id}:${node.id}`);
      if (children?.some((c) => branchSubtreeMatches(c, attachments, queryLower, false, memo))) {
        matched = true;
        break;
      }
    }
  }

  if (!matched) {
    const loose = attachments.unattachedChildren.get(branch.id);
    if (loose?.some((c) => branchSubtreeMatches(c, attachments, queryLower, false, memo))) {
      matched = true;
    }
  }

  memo.set(branch.id, matched);
  return matched;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function renderConversationTree(
  container: HTMLElement,
  options: TreeRenderOptions,
): { readonly visibleBranches: number } {
  const { tree, activeConversationId } = options;
  const queryLower = options.query.trim().toLowerCase();
  const rootBranch = tree.branches.find((b) => b.id === tree.rootId) ?? tree.branches[0];

  if (rootBranch === undefined) {
    const empty = el("p", "tree-empty", "暂无对话记录。");
    container.replaceChildren(empty);
    return { visibleBranches: 0 };
  }

  const activePath = buildActivePath(tree, activeConversationId);
  const attachments = buildAttachments(tree);
  const matchMemo = new Map<number, boolean>();

  if (!branchSubtreeMatches(rootBranch, attachments, queryLower, true, matchMemo)) {
    const empty = el("p", "tree-empty", "没有找到匹配的分支或消息节点。");
    container.replaceChildren(empty);
    return { visibleBranches: 0 };
  }

  let visibleBranches = 0;

  const renderBranch = (
    branch: ConversationTreeBranch,
    isRoot: boolean,
    depth: number,
  ): HTMLElement => {
    visibleBranches++;
    const isActiveBranch = branch.id === activeConversationId;
    const isOnActivePath = activePath.branchIds.has(branch.id);
    const activeCutoff = activePath.cutoffByBranchId.get(branch.id);

    const section = el("div", "tree-branch");
    section.dataset.branchId = String(branch.id);
    section.dataset.depth = String(depth);
    if (isActiveBranch) section.classList.add("is-active-branch");
    if (isOnActivePath) section.classList.add("is-active-path");

    // Branch header (always shown for forked branches, and for root when tree has multiple branches or viewers/running).
    const showHeader =
      !isRoot || tree.branches.length > 1 || branch.isRunning || branch.viewers.length > 0;
    if (showHeader) {
      const head = el("div", "tree-branch-head");

      const titleBtn = el("button", "tree-branch-title-btn");
      titleBtn.type = "button";
      titleBtn.dataset.action = "tree-select-branch";
      titleBtn.dataset.conversationId = String(branch.id);

      const dot = el("span", "tree-branch-dot");
      dot.setAttribute("aria-hidden", "true");
      titleBtn.appendChild(dot);

      const nameEl = el("span", "tree-branch-name", branchDisplayName(branch, isRoot));
      titleBtn.appendChild(nameEl);

      if (branch.schedule !== undefined) {
        titleBtn.appendChild(el("span", "tree-pill", "后台任务"));
      }
      if (isActiveBranch) {
        titleBtn.appendChild(el("span", "tree-pill is-current", "当前"));
      }
      if (branch.isRunning) {
        titleBtn.appendChild(el("span", "tree-pill is-running", "生成中"));
      }
      head.appendChild(titleBtn);

      const actions = el("div", "tree-branch-actions");
      const forkStandaloneBtn = el("button", "tree-mini-btn", "独立分叉");
      forkStandaloneBtn.type = "button";
      forkStandaloneBtn.dataset.action = "tree-fork-standalone";
      forkStandaloneBtn.dataset.conversationId = String(branch.id);
      forkStandaloneBtn.title = "从该分支末尾分叉为独立新对话";
      actions.appendChild(forkStandaloneBtn);

      if (!isRoot) {
        const renameBtn = el("button", "tree-mini-btn", "重命名");
        renameBtn.type = "button";
        renameBtn.dataset.action = "tree-rename-branch";
        renameBtn.dataset.conversationId = String(branch.id);
        actions.appendChild(renameBtn);

        const delBtn = el("button", "tree-mini-btn danger", "删除");
        delBtn.type = "button";
        delBtn.dataset.action = "tree-delete-branch";
        delBtn.dataset.conversationId = String(branch.id);
        actions.appendChild(delBtn);
      }
      head.appendChild(actions);
      section.appendChild(head);

      if (branch.viewers.length > 0) {
        const viewersRow = el("div", "tree-viewers");
        viewersRow.textContent = `正在查看：${branch.viewers.join("、")}`;
        section.appendChild(viewersRow);
      }
    }

    const list = el("ol", "tree-node-list");
    const nodes = branch.nodes;

    // Render any child branches attached before the first semantic node of this branch.
    const unattached = (attachments.unattachedChildren.get(branch.id) ?? []).filter((child) =>
      branchSubtreeMatches(child, attachments, queryLower, false, matchMemo),
    );
    if (unattached.length > 0) {
      const childWrap = el("li", "tree-children-slot");
      for (const child of unattached) {
        childWrap.appendChild(renderBranch(child, false, depth + 1));
      }
      list.appendChild(childWrap);
    }

    if (nodes.length === 0) {
      const emptyLeaf = el("li", "tree-empty-branch");
      const openBtn = el("button", "tree-empty-branch-btn", "（新分支，尚未发送消息）");
      openBtn.type = "button";
      openBtn.dataset.action = "tree-select-branch";
      openBtn.dataset.conversationId = String(branch.id);
      emptyLeaf.appendChild(openBtn);
      list.appendChild(emptyLeaf);
      section.appendChild(list);
      return section;
    }

    const renderNodeItem = (node: ConversationTreeNode): HTMLLIElement => {
      const children = (attachments.byNodeKey.get(`${branch.id}:${node.id}`) ?? []).filter((c) =>
        branchSubtreeMatches(c, attachments, queryLower, false, matchMemo),
      );
      const nodeOnActivePath =
        isOnActivePath && (activeCutoff === undefined || node.entryId <= activeCutoff);
      const isMatch = queryLower.length > 0 && nodeMatchesQuery(node, queryLower);

      const li = el("li", "tree-node-item");
      li.dataset.entryId = String(node.entryId);
      if (nodeOnActivePath) li.classList.add("is-active-path");
      if (node.isForkPoint || children.length > 0) li.classList.add("is-fork-point");
      if (node.role === "system") li.classList.add("is-system");
      if (isMatch) li.classList.add("is-query-match");

      const row = el("div", "tree-node-row");

      const btn = el("button", "tree-node-btn");
      btn.type = "button";
      btn.dataset.action = "tree-select-node";
      btn.dataset.conversationId = String(branch.id);
      btn.dataset.entryId = String(node.entryId);

      const marker = el("span", "tree-node-dot");
      marker.setAttribute("aria-hidden", "true");
      btn.appendChild(marker);

      const content = el("div", "tree-node-content");
      const topLine = el("div", "tree-node-top");
      const speaker = el("span", "tree-node-speaker", node.speaker);
      topLine.appendChild(speaker);
      if (node.toolCount && node.toolCount > 0) {
        topLine.appendChild(el("span", "tree-node-meta", `${node.toolCount} 次工具`));
      }
      if (children.length > 0) {
        topLine.appendChild(el("span", "tree-node-fork-badge", `+${children.length} 分支`));
      }
      content.appendChild(topLine);

      content.appendChild(el("p", "tree-node-preview", node.preview));

      if (node.replyPreview) {
        content.appendChild(el("p", "tree-node-reply", node.replyPreview));
      }

      btn.appendChild(content);
      row.appendChild(btn);

      if (node.role !== "system") {
        const forkBtn = el("button", "tree-node-fork-btn", "分支");
        forkBtn.type = "button";
        forkBtn.dataset.action = "tree-fork-node";
        forkBtn.dataset.conversationId = String(branch.id);
        forkBtn.dataset.entryId = String(node.forkAtEntryId);
        forkBtn.title = "从该轮次之后创建新分支";
        row.appendChild(forkBtn);
      }

      li.appendChild(row);

      if (children.length > 0) {
        const subWrap = el("div", "tree-node-children");
        for (const child of children) {
          subWrap.appendChild(renderBranch(child, false, depth + 1));
        }
        li.appendChild(subWrap);
      }

      return li;
    };

    for (const node of nodes) {
      if (
        queryLower.length === 0 ||
        nodeMatchesQuery(node, queryLower) ||
        (attachments.byNodeKey.get(`${branch.id}:${node.id}`) ?? []).some((c) =>
          branchSubtreeMatches(c, attachments, queryLower, false, matchMemo),
        )
      ) {
        list.appendChild(renderNodeItem(node));
      }
    }

    section.appendChild(list);
    return section;
  };

  const rootEl = renderBranch(rootBranch, true, 0);
  container.replaceChildren(rootEl);
  return { visibleBranches };
}
