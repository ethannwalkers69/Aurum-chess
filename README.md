# Aurum Chess

## Patakbuhin (Node 22.9 pataas)
1. `npm install`
2. Kopyahin ang `.env.example` bilang `.env`
3. Ilagay ang `DATABASE_URL` mula sa Neon (neon.com > project > Connect), pati `DEV_USERNAME`, `DEV_PASSWORD`, `SESSION_SECRET`
4. `npm start`, tapos buksan ang http://localhost:3000

Kusang ginagawa ang mga table. Kung walang `DATABASE_URL`, sa memory muna nagse-save (mawawala kapag ni-restart).

## Online at tournaments
Modes > Online Chess o Tournaments. Para masubukan mag-isa, gumamit ng magkaibang browser o isang incognito window (iisang player ang dalawang karaniwang tab). Para makalaro ang iba sa internet, i-deploy ang server sa host na tumatakbo nang tuloy-tuloy (hal. Render o Railway).

## Developer cheats
Settings > Developer access > login. Nasa Play page ang panel: Best move, Auto hint, Freeze clocks, +1 min.

## Mga limitasyon
- Ang online rooms at tournaments ay nasa memory ng server: mawawala kapag ni-restart, at isang server instance lang ang suportado. Ang resulta ng mga laro at rating ay nase-save sa database.
- Walang login ang ordinaryong player: naka-tie ang profile sa browser.
- Online at tournament games: ang server ang nagche-check ng tira at orasan, at walang developer cheats. Ang laban sa computer ay sa browser tumatakbo, kaya puwede pa ring dayain ang resulta nito.
- Ang mga player na may tag na "demo" sa leaderboard ay sample lang.
- Ang Tailwind ay galing sa CDN; para sa production, i-build ito gamit ang Tailwind CLI.
