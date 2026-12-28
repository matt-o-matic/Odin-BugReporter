// A site's `origin` is its canonical address for links and email. `aliases` lists
// other exact origins that serve the same site, such as a previous hostname.
export const siteOrigins = (site) => [site.origin, ...(site.aliases || [])];

export const siteAllows = (site, origin) =>
  typeof origin === "string" && siteOrigins(site).includes(origin);
