export default async function handler(request, response) {
  // We attach CORS headers so local testing and production both work smoothly
  response.setHeader('Access-Control-Allow-Credentials', true)
  response.setHeader('Access-Control-Allow-Origin', '*')
  response.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS')
  response.setHeader('Access-Control-Allow-Headers', 'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version')

  // Handle preflight OPTIONS request
  if (request.method === 'OPTIONS') {
    response.status(200).end()
    return
  }

  // FORCE REAL-TIME DATA - disable all Vercel/Browser caching
  response.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  response.setHeader('Pragma', 'no-cache')
  response.setHeader('Expires', '0')

  try {
    // We are switching to adsb.lol because OpenSky network explicitly blocks 
    // cloud server IP addresses (like Vercel and Netlify) to prevent scraping.
    // adsb.lol is completely open, free, and unrestricted.
    const res = await fetch("https://api.adsb.lol/v2/lat/0/lon/0/dist/40000", {
      cache: 'no-store'
    });

    if (!res.ok) {
      throw new Error(`ADSB.lol API responded with ${res.status}`);
    }

    const data = await res.json();
    response.status(200).json(data);
  } catch (error) {
    console.error("Proxy error:", error);
    response.status(500).json({ error: "Failed to fetch flight data", details: error.message, stack: error.stack });
  }
}
