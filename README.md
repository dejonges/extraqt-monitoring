# EXTRAQT Monitoring

Dashboard voor de closed-loop installaties van EXTRAQT (warmtepomp, meestal Ecoforest, op een gesloten bron in een meer).
Hoofdpagina met alle installaties, KPI's en meldingen; doorklikken naar een detaildashboard per installatie.

## Hoe het werkt

- **Data live uit InfluxDB.** Elke installatie is een measurement (UUID) in de bucket; sensoren in tag `SensorID`, waarde in veld `Value`.
  Er wordt niets naar GitHub gedownload.
- **Proxy (`worker/`)**: een Cloudflare Worker houdt de InfluxDB-token geheim, controleert het wachtwoord
  (sessie van 30 dagen) en laat enkel Flux-leesvragen op de eigen bucket door. Identieke vragen worden 60 s gecachet.
- **Pagina (`site/`)**: statische HTML/JS op GitHub Pages, zonder geheimen. Grafieken met Plotly (meegeleverd in `site/lib/`).
- **Uitrollen**: `.github/workflows/deploy.yml` bij elke push op `main` (of manueel): eerst de Worker, dan de pagina.

## Eenmalige instelling

1. **Settings → Pages → Source:** GitHub Actions.
2. **Settings → Secrets and variables → Actions:**
   - `CLOUDFLARE_API_TOKEN` (sjabloon "Edit Cloudflare Workers") en `CLOUDFLARE_ACCOUNT_ID`
   - `INFLUX_URL`, `INFLUX_ORG`, `INFLUX_BUCKET`, `INFLUX_TOKEN`
   - `DASHBOARD_PASSWORD`
   - optioneel `INSTALLATIONS`: namen per UUID als startwaarde (namen kan je ook in het dashboard zelf invullen via "Naam wijzigen"; die worden bewaard in Cloudflare KV), bv.
     `{"018d168d-017f-7adc-8bb9-64ef0e983d60": {"name": "Project X", "location": "Gent"}, "telegraf_test": {"hidden": true}}`

## Meldingen (eigen analyses)

Drempels staan bovenaan `site/app.js` (`RULES`): offline na 15 min zonder data, actieve en recente Ecoforest-alarmbits
(`Al_*`, `Alarma_*`, `Alarm_Staus_*`, `Apagado_Seguridad`), brine naar de bron kouder dan −3 °C, ΔT bronzijde buiten 0,3–5 K
tijdens werking, SPF over 24 u onder 2,5.

Buitentemperatuur ter controle van de voeler: Open-Meteo (gratis, zonder sleutel), op basis van de locatie of coördinaten die je via "Naam wijzigen" invult.
