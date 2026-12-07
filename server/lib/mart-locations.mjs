// Reviewed against the mirrored standard fs storefronts. The listed arena is
// the map module (not the display town). Ordinary single-floor rooms use 0.
// Keep custom layouts and ambiguous names out. A fifth field records the one
// verified coordinate-only replacement of a regular storefront.
export const standardMartRooms = Object.freeze([
  ["ajiro-poke-mart", "route13", 1, "route13-CAjWU7rQ.json"],
  ["cerulean-poke-mart", "cerulean", 7, "cerulean-ChJwHqw6.json"],
  ["cinnabar-poke-mart", "cinnabar", 3, "cinnabar-Bg7YXUAM.json"],
  ["dewford-poke-mart", "littleroot", 10, "littleroot-___AjF1l.json"],
  ["ever-grande-poke-mart", "ever-grande", 2, "ever-grande-CkKv3vBX.json"],
  ["fortree-poke-mart", "fortree", 6, "fortree-CggxhskT.json"],
  ["four-island-poke-mart", "sevii-quest", 1, "sevii-quest-CxwgDXIq.json"],
  ["fuchsia-poke-mart", "vermilion", 26, "vermilion-BACYIusQ.json"],
  ["hearth-springs-poke-mart", "rock-tunnel", 2, "rock-tunnel-CZmCOHpZ.json"],
  ["larousse-poke-mart", "mossdeep", 22, "mossdeep-BGaIIGKX.json"],
  ["pewter-poke-mart", "pewter", 3, "pewter-CzpRn_Md.json"],
  ["purika-poke-mart", "sootopolis", 26, "sootopolis-tfaOuh-l.json"],
  ["rubello-poke-mart", "route119", 4, "route119-BywqZ1lX.json"],
  ["rustboro-poke-mart", "rustboro", 4, "rustboro-DHLqy8nN.json"],
  // This storefront omits kind; native py() resolves model fs to poke-mart.
  ["saffron-poke-mart", "saffron", 18, "saffron-C-Jz2evF.json"],
  ["slateport-poke-mart", "slateport", 1, "slateport-B0pTanW0.json"],
  ["sootopolis-poke-mart", "sootopolis", 11, "sootopolis-tfaOuh-l.json"],
  ["vermilion-poke-mart", "vermilion", 2, "vermilion-BACYIusQ.json", "world-vermilion.spec-63WvsTLC.json"],
  ["viridian-poke-mart", "kanto", 37, "kanto-VR0ulboW.json"],
  ["volley-town-poke-mart", "lilycove", 2, "lilycove-Bqa6opHD.json"],
  ["cherrygrove-mart", "cherrygrove", 1, "cherrygrove-D3z3HXYu.json"],
  ["exchange-service-corner", "battle-frontier", 8, "battle-frontier-ByL1nDtS.json"],
  ["silver-mart", "mt-silver", 1, "mt-silver-AJF4uz9x.json"],
  // Johto and Frontier storefronts that a world patch adds as their own single building.
  ["azalea-mart", "azalea", 1, "", undefined, "world-azalea.spec-SHgybuQQ.json"],
  ["blackthorn-poke-mart", "blackthorn", 2, "", undefined, "world-blackthorn.spec-M6Kriulj.json"],
  ["bonitaville-poke-mart", "goldenrod", 24, "", undefined, "world-goldenrod.spec-CriqvBwa.json"],
  ["catalia-poke-mart", "new-bark", 7, "", undefined, "world-new-bark.spec-DAoBw4KT.json"],
  ["fallarbor-poke-mart", "fallarbor", 1, "", undefined, "world-fallarbor.spec-i9Nxmc7C.json"],
  ["goldenrod-poke-mart", "goldenrod", 8, "", undefined, "world-goldenrod.spec-CriqvBwa.json"],
  ["indigo-plateau-poke-mart", "indigo", 2, "", undefined, "world-indigo.spec-CcBdGiQ8.json"],
  ["lavaridge-poke-mart", "chimney", 2, "", undefined, "world-chimney.spec-CWwIgXDP.json"],
  ["lavender-poke-mart", "lavender", 1, "", undefined, "world-lavender.spec-BEZsXoc0.json"],
  ["mahogany-poke-mart", "mahogany", 1, "", undefined, "world-mahogany.spec-B5vNH4DZ.json"],
  ["marion-poke-mart", "olivine", 14, "", undefined, "world-olivine.spec-C8ez01Z6.json"],
  ["mossdeep-poke-mart", "mossdeep", 2, "", undefined, "world-mossdeep.spec-DrWTpUr1.json"],
  ["olivine-poke-mart", "olivine", 2, "", undefined, "world-olivine.spec-C8ez01Z6.json"],
  ["palmpona-swap-stall", "azalea", 13, "", undefined, "world-azalea.spec-SHgybuQQ.json"],
  ["reception-supply", "route23", 2, "", undefined, "world-route23.spec-CWUhI_xb.json"],
  ["stone-town-stone-shop", "vermilion", 34, "", undefined, "world-vermilion.spec-63WvsTLC.json"],
  ["whitestone-poke-mart", "whitestone", 1, "", undefined, "world-whitestone.spec-OnR_-QW_.json"],
  // Not bound after review: Cianwood's patch removes buildings.1 (every later
  // index shifts) and Ecruteak's storefront is en_fs, not the fs convention.
].map(Object.freeze));

// Native ta_depart and ko_depart both resolve to celadon-dept-store, whose
// floors run lobby, aisles, hall, aisles, hall, roof. The lobby and retail
// floors have cashiers; Celadon's 6F roof also has the two drinks machines.
export const celadonDepartment = Object.freeze({
  id: "celadon-department-store", world: "saffron", house: 68, file: "saffron-C-Jz2evF.json",
  cashierFloors: Object.freeze([0, 1, 2, 3, 4]), vendingFloor: 5,
});
export const departmentStoreIds = Object.freeze(["celadon-department-store", "goldenrod-department-store"]);
export const goldenrodDepartment = Object.freeze({
  id: "goldenrod-department-store", world: "goldenrod", house: 3, file: "world-goldenrod.spec-CriqvBwa.json",
  cashierFloors: Object.freeze([0, 1, 2, 3, 4]),
});