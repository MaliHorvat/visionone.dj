# VisionOne DJ

Spletna aplikacija z dvema deckoma, samodejnim mixom in YouTube iskanjem.

## Objava (GitHub → Vercel)
1. Vsebino te mape naloži v nov GitHub repozitorij.
2. V Vercelu ga uvozi. Framework Preset: **Other**, brez build ukaza.
3. V *Settings → Environment Variables* dodaj `YOUTUBE_API_KEY`, nato ponovno objavi (Redeploy).
   Po želji dodaj še `APP_PIN`, da iskanja ne more porabljati kdorkoli.
4. V *Settings → Domains* dodaj poddomeno in pri Neoservu nastavi zapis, ki ga izpiše Vercel.

## YouTube API ključ
1. console.cloud.google.com → nov projekt.
2. *APIs & Services → Library* → **YouTube Data API v3** → Enable.
3. *Credentials → Create credentials → API key*. Pri *API restrictions* izberi samo YouTube Data API v3.

Brez ključa delajo datoteke in lepljenje posameznih YouTube povezav, iskanje pa ne; iz playliste pride največ 15 pesmi.

## Lokalno
Node 20.12 ali novejši: `.env.example` kopiraj v `.env`, nato `npm run local` in odpri http://localhost:3000.

## Uporaba
- **Začni mix**: predvaja seznam in sam dela prehode. **Zmiksaj zdaj** (tipka N): prehod na naslednjem taktu.
- **Vsaka pesem → DJ izbere**: program poišče intro, drop in break. Iz pesmi izstopi na meji fraze (običajno po 1,5 do 2,5 min), nova pa pride na drop. Prehodi se menjajo: zlivanje basov, filter, na drop; pri prevelikih razlikah v tempu odmev.
- **Sam izbiraj vrstni red**: za naslednjo izbere pesem z najbližjim tempom.
- **Uvoz playliste**: povezavo do YouTube playliste prilepi v iskalno polje (javna ali nenavedena, do 200 pesmi; brez API ključa do 15). **Dodaj mapo** uvozi vso glasbo iz mape.
- **Začni tu / Končaj tu**: shrani točki, npr. da preskočiš uvod videa.
- **Prva doba +1**: če program napačno zadene začetek takta. **½ / 2× BPM**: če zazna polovični ali dvojni tempo.
- Dvoklik na drsnik ga vrne na sredino. Preslednica: predvajaj / pavza.
- Pesmi in seznam se shranijo v tem brskalniku in se ne naložijo na strežnik.

## Omejitve YouTuba
YouTube ne da dostopa do zvoka, zato za videe ni samodejnega BPM, beatmatcha in EQ. Njegova pravila ne dovolijo
samodejnega predvajanja dveh predvajalnikov hkrati, zato se prvi video stiša, nato se začne drugi.
Zavihek naj ostane viden, ko se predvaja YouTube. Pojavijo se lahko tudi oglasi.
