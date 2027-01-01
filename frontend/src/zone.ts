/**
 * Nombre de la zona (barrio y municipio) donde está el transmisor, para la lista «En servicio».
 * Se calcula en su propio teléfono con OpenStreetMap y solo se envía el nombre, nunca el punto.
 */
let last: { lat: number; lng: number; label: string | null } | null = null;
let pending = false;

function km(aLat: number, aLng: number, bLat: number, bLng: number) {
  const dy = (aLat - bLat) * 111.32;
  const dx = (aLng - bLng) * 111.32 * Math.cos((aLat * Math.PI) / 180);
  return Math.sqrt(dx * dx + dy * dy);
}

/** Devuelve la última zona conocida y, si el transmisor se movió más de 1 km, la vuelve a buscar. */
export function zoneFor(lat: number, lng: number, onNew: (label: string) => void): string | null {
  if (!pending && (!last || km(lat, lng, last.lat, last.lng) > 1)) {
    pending = true;
    fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=14&accept-language=es&lat=${lat.toFixed(4)}&lon=${lng.toFixed(4)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        const a = j?.address ?? {};
        const barrio = a.suburb || a.neighbourhood || a.quarter || a.village || a.hamlet;
        const muni = a.city_district || a.town || a.county || a.city;
        const label = [barrio, muni && muni !== barrio ? muni : null].filter(Boolean).join(', ').slice(0, 60) || null;
        last = { lat, lng, label };
        if (label) onNew(label);
      })
      .catch(() => {})
      .finally(() => (pending = false));
  }
  return last?.label ?? null;
}
