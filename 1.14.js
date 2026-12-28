const { name, type = "0", rules: rulesFile } = $arguments;

const ENDPOINT_TYPES = ["wireguard", "tailscale", "masque-client"];

// 1. 读取模板
const config = JSON.parse($files[0]);
config.outbounds ??= [];
config.route ??= {};
config.route.rules ??= [];

// 2. 追加自定义规则（插在 Clash Global 规则之后）
if (rulesFile) {
  try {
    const raw = await produceArtifact({ type: "file", name: rulesFile });
    const custom = JSON.parse(raw || "[]");
    if (!Array.isArray(custom)) throw new Error("规则文件必须是 JSON 数组");

    const seen = new Set(config.route.rules.map((r) => JSON.stringify(r)));
    const added = custom.filter((r) => {
      const key = JSON.stringify(r);
      return !seen.has(key) && seen.add(key);
    });

    const i = config.route.rules.findIndex(
      (r) => r.clash_mode?.toLowerCase() === "global"
    );
    config.route.rules.splice(i < 0 ? config.route.rules.length : i + 1, 0, ...added);
  } catch (e) {
    // 自定义规则读取失败，不影响主配置生成
    console.log(`自定义规则加载失败: ${rulesFile} ${e.message ?? e}`);
  }
}

// 3. 拉取订阅或合集节点
const produced = await produceArtifact({
  name,
  type: /^1$|col/i.test(type) ? "collection" : "subscription",
  platform: "sing-box",
  produceType: "internal",
});

// 4. 过滤无效节点和重名节点
const usedTags = new Set(
  [...config.outbounds, ...(config.endpoints ?? [])].map((o) => o.tag)
);
let proxies = (Array.isArray(produced) ? produced : []).filter(
  (p) => p?.tag && !usedTags.has(p.tag) && usedTags.add(p.tag)
);

// 移除 detour 指向不存在目标的节点（否则 sing-box 无法启动）
for (let count = -1; count !== proxies.length; ) {
  count = proxies.length;
  const tags = new Set([...config.outbounds, ...proxies].map((o) => o.tag));
  proxies = proxies.filter((p) => !p.detour || tags.has(p.detour));
}

// 5. 迁移 1.15 弃用字段（1.17 移除）
proxies.forEach((p) => {
  if (p.type === "wireguard") {
    p.peers?.forEach((peer) => delete peer.allowed_ips);
  }
  const tls = p.tls;
  if (tls) {
    if (tls.record_fragment === true) tls.fragment = "record";
    else if (tls.fragment === true) tls.fragment = "segment";
    else if (tls.fragment === false) delete tls.fragment;
    delete tls.record_fragment;
  }
});

// 6. 分别写入 outbounds 和 endpoints
const endpoints = proxies.filter((p) => ENDPOINT_TYPES.includes(p.type));
config.outbounds.push(...proxies.filter((p) => !ENDPOINT_TYPES.includes(p.type)));
if (endpoints.length) config.endpoints = [...(config.endpoints ?? []), ...endpoints];

// ShadowTLS 辅助出站只供 detour 引用，不加入节点组
const detours = new Set(proxies.map((p) => p.detour).filter(Boolean));
const nodes = proxies.filter(
  (p) => !(p.type === "shadowtls" && detours.has(p.tag))
);
if (!nodes.length) throw new Error(`没有可用节点，请检查订阅: ${name}`);

const allTags = nodes.map((p) => p.tag);
// Relay 只加入没有 detour 的终端节点
const terminalTags = nodes.filter((p) => !p.detour).map((p) => p.tag);

// 7. 节点加入各节点组并去重
config.outbounds.forEach((group) => {
  if (!Array.isArray(group.outbounds)) return;
  const tags = group.tag === "Relay" ? terminalTags : allTags;
  group.outbounds = [...new Set([...group.outbounds, ...tags])];
});

// 8. 输出最终配置
$content = JSON.stringify(config, null, 2);
