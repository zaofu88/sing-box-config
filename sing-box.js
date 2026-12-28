const { type, name } = $arguments;

const ENDPOINT_TYPES = ["wireguard", "tailscale", "masque-client"];
// 订阅里的流量/到期提示等伪节点
const INFO_NODE = /剩余|到期|过期|官网|官址|套餐|流量\s*[:：]|expire|traffic\s*[:：]/i;

// 地区匹配表：键对应模板中的 xx 和 xx-auto 组
const REGIONS = {
  hk: /港|hong\s?kong|🇭🇰|(?<![a-z])hk(?![a-z])/i,
  de: /德|germany|🇩🇪|(?<![a-z])de(?![a-z])/i,
  tw: /台湾|臺灣|台灣|台北|taiwan|🇹🇼|(?<![a-z])tw(?![a-z])/i,
  jp: /日本|东京|東京|大阪|japan|🇯🇵|(?<![a-z])jp(?![a-z])/i,
  sg: /新加坡|狮城|獅城|singapore|🇸🇬|(?<![a-z])sg(?![a-z])/i,
  us: /美|united\s?states|🇺🇸|(?<![a-z])(us|usa)(?![a-z])/i,
};

const config = JSON.parse($files[0]);

// 1. 拉取订阅或合集节点
const produced = await produceArtifact({
  name,
  type: /^1$|col/i.test(type) ? "collection" : "subscription",
  platform: "sing-box",
  produceType: "internal",
});

// 2. 过滤无效节点、伪节点、重名节点
const usedTags = new Set(
  [...config.outbounds, ...(config.endpoints ?? [])].map((o) => o.tag)
);
let proxies = (Array.isArray(produced) ? produced : []).filter(
  (p) =>
    p?.tag && !INFO_NODE.test(p.tag) && !usedTags.has(p.tag) && usedTags.add(p.tag)
);

// 移除 detour 指向不存在目标的节点（否则 sing-box 无法启动）
for (let count = -1; count !== proxies.length; ) {
  count = proxies.length;
  const tags = new Set([...config.outbounds, ...proxies].map((o) => o.tag));
  proxies = proxies.filter((p) => !p.detour || tags.has(p.detour));
}

// 3. 迁移 1.15 弃用字段（1.17 移除）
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

// ShadowTLS 辅助出站只供 detour 引用，不加入节点组
const detours = new Set(proxies.map((p) => p.detour).filter(Boolean));
const nodeTags = proxies
  .filter((p) => !(p.type === "shadowtls" && detours.has(p.tag)))
  .map((p) => p.tag);
if (!nodeTags.length) throw new Error(`没有可用节点，请检查订阅: ${name}`);

// 4. 按地区填充节点组
config.outbounds.forEach((group) => {
  if (!Array.isArray(group.outbounds)) return;
  const key = group.tag.replace(/-auto$/, "");
  if (key === "all") group.outbounds.push(...nodeTags);
  else if (REGIONS[key])
    group.outbounds.push(...nodeTags.filter((t) => REGIONS[key].test(t)));
});

// 5. 删除没有节点的地区组，并清理引用（避免静默直连）
const empty = new Set(
  config.outbounds.filter((o) => o.outbounds?.length === 0).map((o) => o.tag)
);
config.outbounds = config.outbounds.filter((o) => !empty.has(o.tag));
config.outbounds.forEach((group) => {
  if (!group.outbounds) return;
  group.outbounds = group.outbounds.filter((t) => !empty.has(t));
  if (empty.has(group.default)) group.default = "all-auto";
});

// 6. 写入节点
config.outbounds.push(...proxies.filter((p) => !ENDPOINT_TYPES.includes(p.type)));
const endpoints = proxies.filter((p) => ENDPOINT_TYPES.includes(p.type));
if (endpoints.length) config.endpoints = [...(config.endpoints ?? []), ...endpoints];

$content = JSON.stringify(config, null, 2);
