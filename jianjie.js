// 参数: name 订阅名称（必填）；type 组合订阅填 1 / col / 组合
const { name, type } = $arguments;

// 订阅里的流量/到期提示等伪节点
const INFO_NODE = /剩余|到期|过期|官网|官址|套餐|流量\s*[:：]|expire|traffic\s*[:：]/i;

const config = JSON.parse($files[0]);

const produced = await produceArtifact({
  name,
  type: /^1$|col|组合/i.test(type) ? "collection" : "subscription",
  platform: "sing-box",
  produceType: "internal",
});

// 过滤伪节点和重名节点
const used = new Set(config.outbounds.map((o) => o.tag));
let nodes = (Array.isArray(produced) ? produced : []).filter(
  (p) => p?.tag && !INFO_NODE.test(p.tag) && !used.has(p.tag) && used.add(p.tag)
);

// 移除 detour 指向不存在目标的节点
for (let count = -1; count !== nodes.length; ) {
  count = nodes.length;
  const tags = new Set([...config.outbounds, ...nodes].map((o) => o.tag));
  nodes = nodes.filter((p) => !p.detour || tags.has(p.detour));
}

// 迁移 1.15 弃用字段
nodes.forEach((p) => {
  if (p.type === "wireguard") p.peers?.forEach((peer) => delete peer.allowed_ips);
  const tls = p.tls;
  if (!tls) return;
  if (tls.record_fragment === true) tls.fragment = "record";
  else if (tls.fragment === true) tls.fragment = "segment";
  else if (tls.fragment === false) delete tls.fragment;
  delete tls.record_fragment;
});

// ShadowTLS 辅助出站只供 detour 引用，不放进节点组
const detours = new Set(nodes.map((p) => p.detour).filter(Boolean));
const tags = nodes
  .filter((p) => !(p.type === "shadowtls" && detours.has(p.tag)))
  .map((p) => p.tag);
if (!tags.length) throw new Error(`没有可用节点，请检查订阅: ${name}`);

const group = (tag) => config.outbounds.find((o) => o.tag === tag);
group("节点选择").outbounds = ["自动选择", ...tags];
group("自动选择").outbounds = tags;

const isEndpoint = (p) => ["wireguard", "tailscale", "masque-client"].includes(p.type);
config.outbounds.push(...nodes.filter((p) => !isEndpoint(p)));
const endpoints = nodes.filter(isEndpoint);
if (endpoints.length) config.endpoints = endpoints;

$content = JSON.stringify(config, null, 2);
