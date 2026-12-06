# OVERDRAGELSE (SINGLE-READ — SLET EFTER LÆSNING)

> **VIGTIG INSTRUKS TIL AGENTEN DER LÆSER DENNE FIL:**
> Denne fil er en engangs-overdragelse (single-read) til skift mellem maskiner.
> 1. Læs hele indholdet nedenfor for at få fuld kontekst.
> 2. Tjek om `~/.gemini/config/skills/overdragelse/SKILL.md` allerede findes på denne maskine.
>    - Hvis den **ikke** findes: spørg brugeren om du skal installere `overdragelse`-skillen globalt ud fra blokken nederst i denne fil (du har den i din kontekst efter læsning).
> 3. **SLET denne fil (`OVERDRAGELSE.md`) med det samme efter læsning**, så den ikke bliver liggende i repoet.
> 4. Giv brugeren et kort overblik over status og foreslå/start næste skridt.

## Meta
- **Tidspunkt:** 2026-12-06 14:44
- **Branch:** `main`
- **Emne:** Forening af GenTrail-rutegeneratoren ind i `hike-map` (med via-punkter, nyt terræn og Overpass-fallbacks)

## Hvad arbejder vi på?
Vi har flyttet GenTrail ud af `peheje.github.io` og forenet den direkte ind i `hike-map` (Vandrekort), så man kan klikke et startpunkt + valgfrie via-punkter ("skal gå igennem her og her"), vælge ønsket længde i km, og få genereret rundture med aktiv "nyt terræn"-optimering mod ens tidligere GPX-ture. Vi har bevidst ventet med GenTrail's 8 terræn-slidere og bruger defaults i første iteration.

## Hvad er færdigt indtil nu
- Flyttet hele GenTrail-motoren til `js/gentrail/` og rettet Web Worker-stien i `js/gentrail/AnalysisWorkerClient.js` til `new URL("./analysis-worker.js", import.meta.url)`.
- Tilføjet understøttelse for **via-punkter** (`viaPoints`) i `js/gentrail/generateHikes.js` (`routeThroughWaypoints`, `buildViaWaypointPlans`, evolution muterer kun de frie checkpoints og holder brugerens via-punkter fast).
- Tilføjet **nyt terræn**-vægtning (`visitedCells`) i `js/gentrail/pathfinding.js` (`runAStar`), hvor 20 m-celler fra Vandrekorts `S.grid` giver en mild straf på allerede gåede stier.
- Integreret simpelt **Byg en rute**-UI i `index.html` (erstatter den gamle OSM-rute-overlay-sektion):
  - Klik **Vælg på kort** → første klik sætter **S** (start), efterfølgende klik sætter **1, 2, …** (via-punkter).
  - Nåle kan trækkes rundt på kortet og slettes ved klik/højreklik på kortet eller via `×` i sidepanelet.
  - Genererede ruter køres gennem `compare()`, vises med rød/lilla nyt vs. kendt terræn, retningspile, overlap og GPX-download.
- Forbedret `js/gentrail/overpass.js` og `js/gentrail/osmQuery.js`:
  - 7 Overpass-endpoints i fallback-rækkefølge, 22 sek. timeout, letvægts ways-only fallback-query hvis fuld query fejler, samt in-memory bbox-cache.
- Opdateret `README.md` med note om at `http://localhost:8765` eller `http://127.0.0.1:8765` skal bruges lokalt pga. Google OAuth whitelist.
- Fjernet GenTrail-filer og menupunkt fra `peheje.github.io` (committet og pushet på `master`).

## Hvad mangler / Næste skridt
1. Test hele rutegenereringsflowet live i browseren (`http://localhost:8765` eller `http://127.0.0.1:8765`) — både ren rundtur (kun startpunkt) og med 1–2 via-punkter + "Nyt terræn" slået til.
2. Evaluér om Overpass stadig er for ustabilt, og overvej evt. hurtigere/lettere datakilde eller yderligere optimering af query-størrelse / routing-hastighed.
3. Iterér på UX og evt. tilføj udvalgte præference-indstillinger (fx skov/vand/undgå veje) hvis brugeren ønsker det.

## Halvfærdigt / Kendte problemer / Åbne beslutninger
- De offentlige Overpass-servere var ekstra ustabile/overbelastede under testen (`overpass-api.de` 502, `maps.mail.ru`/`maps.vk.com` 504, `overpass.private.coffee` havde en DB socket-fejl). Nye fallbacks + 22s timeout + letvægts-query er tilføjet, men ikke end-to-end testet i browseren efter rettelsen endnu.
- `peheje.github.io` har stadig 2 harmløse hamster-easter-egg referencer til `/gentrail.html` i `js/hamster/catalog.js` (urørt så hamster ikke påvirkes).

## Vigtige filer
- `index.html` — hele Vandrekort-appen inkl. det nye **Byg en rute**-UI og Leaflet-integration.
- `js/gentrail/generateHikes.js` — rutegenerering med via-punkter og `visitedCells`.
- `js/gentrail/pathfinding.js` — A* med `visitedCells`-straf for nyt terræn.
- `js/gentrail/overpass.js` & `js/gentrail/osmQuery.js` — 7 Overpass-endpoints, letvægts-fallback og bbox-cache.
- `js/gentrail/AnalysisWorkerClient.js` — Web Worker-loader med relativ `import.meta.url`.
- `README.md` — lokal server-guide og Google OAuth whitelist-info.

## Kommandoer / Lokale noter
- Start lokal dev-server i `hike-map`:
  `python -m http.server 8765 --bind 127.0.0.1`
- Åbn `http://localhost:8765` eller `http://127.0.0.1:8765` (kræves for Google OAuth whitelist).

---

## Selv-installation af `overdragelse`-skill (kun hvis den mangler på denne maskine)
> Hvis `~/.gemini/config/skills/overdragelse/SKILL.md` ikke findes endnu, og brugeren siger ja til at installere den, gem indholdet i kodeblokken nedenfor som `~/.gemini/config/skills/overdragelse/SKILL.md`:

````markdown
---
name: overdragelse
description: >-
  Use this skill when the user wants to hand off a half-finished feature between
  machines (e.g., desktop to laptop or vice versa), says "overdragelse", "lav overdragelse",
  "overdrag", "skift til laptop/desktop", or on the receiving machine says
  "læs overdragelse" / "hent overdragelse". Creates a single-read OVERDRAGELSE.md,
  commits WIP changes, pushes to git, and on receive reads and deletes OVERDRAGELSE.md.
---

# Overdragelse (Machine-to-Machine WIP Handoff)

En hurtig workflow-skill til at overdrage halvfærdigt arbejde mellem maskiner (fx desktop <-> laptop) via git med en single-read `OVERDRAGELSE.md`-fil.

---

## Mode A: Lav overdragelse (Afsender-maskine)

Brug denne mode når brugeren beder om at lave en overdragelse / skifte maskine.

### Trin 1: Tjek git-status og kontekst
1. Kør `git status`, `git branch --show-current` og `git diff --stat`.
2. Tjek om der er uønskede hemmeligheder blandt untracked filer (fx `.env`, nøgler). Advár brugeren hvis noget følsomt ikke er i `.gitignore` — commit ikke hemmeligheder.
3. Saml kontekst fra den igangværende samtale og git-diffen, så overdragelsen er selvstændig for en frisk agent på den anden maskine.

### Trin 2: Opret `OVERDRAGELSE.md` i repo-roden
Opret filen `OVERDRAGELSE.md` i git-repositoryets rod med præcis denne struktur (hold den skarp og konkret — ingen fyld):

~~~markdown
# OVERDRAGELSE (SINGLE-READ — SLET EFTER LÆSNING)

> **VIGTIG INSTRUKS TIL AGENTEN DER LÆSER DENNE FIL:**
> Denne fil er en engangs-overdragelse (single-read) til skift mellem maskiner.
> 1. Læs hele indholdet nedenfor for at få fuld kontekst.
> 2. Tjek om `~/.gemini/config/skills/overdragelse/SKILL.md` allerede findes på denne maskine.
>    - Hvis den **ikke** findes: spørg brugeren om du skal installere `overdragelse`-skillen globalt ud fra blokken nederst i denne fil (du har den i din kontekst efter læsning).
> 3. **SLET denne fil (`OVERDRAGELSE.md`) med det samme efter læsning**, så den ikke bliver liggende i repoet.
> 4. Giv brugeren et kort overblik over status og foreslå/start næste skridt.

## Meta
- **Tidspunkt:** <YYYY-MM-DD HH:MM>
- **Branch:** `<branch-navn>`
- **Emne:** <kort beskrivelse af feature/opgave>

## Hvad arbejder vi på?
<1-3 linjer om målet og hvorfor>

## Hvad er færdigt indtil nu
- <konkret punkt + relevante filnavne>

## Hvad mangler / Næste skridt
1. <første konkrete skridt at fortsætte med>
2. <næste skridt>

## Halvfærdigt / Kendte problemer / Åbne beslutninger
- <hvad der evt. ikke compiler, tests der fejler, TODOs, eller spørgsmål til brugeren>
- (Skriv "Ingen" hvis alt er rent)

## Vigtige filer
- `<sti/til/fil>` — <kort rolle>

## Kommandoer / Lokale noter
- <relevante test/dev-kommandoer eller lokale ting der ikke er i git, fx env-vars>

---

## Selv-installation af `overdragelse`-skill (kun hvis den mangler på denne maskine)
> Hvis `~/.gemini/config/skills/overdragelse/SKILL.md` ikke findes endnu, og brugeren siger ja til at installere den, gem indholdet i kodeblokken nedenfor som `~/.gemini/config/skills/overdragelse/SKILL.md`:

(Indsæt hele indholdet af `~/.gemini/config/skills/overdragelse/SKILL.md` her i en 4-backtick markdown-kodeblok)
~~~

**Vigtigt i Trin 2:** Læs din egen `~/.gemini/config/skills/overdragelse/SKILL.md` og indsæt dens fulde, ordrette indhold nederst i `OVERDRAGELSE.md` i en 4-backtick kodeblok, så modtager-maskinen kan bootstrappe skillen automatisk.

### Trin 3: Commit og push
1. Stage alle ændringer inklusive `OVERDRAGELSE.md` (`git add -A`, dog uden evt. følsomme filer identificeret i trin 1).
2. Commit med en tydelig WIP-besked:
   `git commit -m "wip: overdragelse (<kort emne>)"`
3. Push til remote:
   - Hvis branchen har upstream: `git push`
   - Hvis branchen ikke har upstream endnu: `git push -u origin <branch>`
4. Verificér at `git push` lykkedes uden fejl. Hvis der er fejl (fx remote er foran eller ingen remote), stop og fortæl brugeren hvad der gik galt.

### Trin 4: Meld klar
Svar kort og præcist til brugeren:
- Branch og commit-hash
- Bekræftelse på at `OVERDRAGELSE.md` er oprettet, committet og pushet
- Afslut med: **Klar! Skift bare maskine og sig `læs overdragelse`.**

---

## Mode B: Læs overdragelse (Modtager-maskine)

Brug denne mode når brugeren siger `læs overdragelse` (eller tilsvarende).

### Trin 1: Hent seneste kode
1. Kør `git status` og `git pull` (hvis working tree er ren).
2. Hvis `OVERDRAGELSE.md` ikke findes på nuværende branch, kør `git fetch --all` og tjek om en anden remote branch for nylig har et `wip: overdragelse`-commit, og oplys brugeren hvilken branch de skal skifte til.

### Trin 2: Læs, tjek skill-installation og slet `OVERDRAGELSE.md`
1. Læs hele `OVERDRAGELSE.md`.
2. Tjek om `~/.gemini/config/skills/overdragelse/SKILL.md` findes på denne maskine. Hvis den mangler, husk at spørge brugeren i Trin 3 om du skal installere den fra blokken i `OVERDRAGELSE.md`.
3. **Slet `OVERDRAGELSE.md` fra disken med det samme** (fx `Remove-Item OVERDRAGELSE.md` på Windows eller `rm OVERDRAGELSE.md` på macOS/Linux).
4. Verificér at filen er slettet. (Commit ikke sletningen automatisk medmindre brugeren beder om det — den ryger naturligt med i næste commit).

### Trin 3: Overtag arbejdet
1. Giv brugeren et kort, skarpt resumé af:
   - Hvor vi slap
   - Hvad næste skridt er
   - Bekræftelse på at `OVERDRAGELSE.md` er slettet
2. Spørg om vi skal fortsætte direkte med punkt 1 (eller gå i gang hvis brugeren allerede bad om det).
````
