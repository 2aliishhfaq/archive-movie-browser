// The public ReelBox web app currently has one indexable page. Admin is private and is not
// included in the sitemap; legacy Orphaned Films routes are not exposed by this deployment.
const SITE = 'https://reelboxe.vercel.app';

export function sitemap() {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${SITE}/</loc></url>\n</urlset>\n`;
}

export default function handler(req, res) {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, s-maxage=86400');
  res.status(200).send(sitemap());
}
