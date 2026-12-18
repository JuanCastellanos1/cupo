# Plan: sugerencias de ruta de la comunidad

> **2026-12-18: el editor se simplificó.** Ya no hay borradores, selección de puntos, «Rehacer tramo», plantillas ni archivos. El flujo es: «Reportar un error» → «El recorrido está mal» o «Ya no pasa» → tocar el mapa (solo el tramo que cambió, empezando y terminando sobre la ruta gris; `spliceRoute` en `js/suggest-core.js` lo une) → una frase → Enviar. «Falta una ruta» dibuja una ruta nueva completa. Lo que sigue describe el diseño anterior.

Fecha: 2026-12-17. Estado: implementado (v1, sin servidor).

> **Actualización 2026-12-17:** se añadió Supabase como base de datos y un panel de admin (`admin.html`).
> Las secciones sobre `SUGGEST_ENDPOINT` quedan reemplazadas por [SUPABASE.md](SUPABASE.md). Sin Supabase
> configurado, todo funciona como se describe abajo (enlace o archivo).

## Objetivo

Que cualquier usuario pueda proponer, desde el mapa:

1. **Corrección de trazado** de una ruta existente, partiendo de la ruta actual como plantilla.
2. **Ruta nueva** dibujada desde cero (o copiando otra ruta como punto de partida).
3. **Ruta que ya no opera** (aviso sin dibujo).

Y que el mantenedor pueda revisar la sugerencia en el mismo mapa y aplicarla a los datos con un comando.

## Restricción clave

Cupo es un sitio estático (GitHub Pages, sin servidor ni base de datos). Algo tipo Waze, donde todos ven las
sugerencias de los demás al instante, necesita un servidor. Por eso la v1 queda así:

- Todo el dibujo y la edición ocurre en el navegador. Los borradores se guardan en el propio teléfono (`localStorage`).
- La sugerencia se envía como **enlace** (cabe entera en el `#` de la URL, que no viaja a ningún servidor) por
  WhatsApp/correo con el menú de compartir del teléfono, o como **archivo `.json`**.
- Hay un punto de conexión opcional (`js/config.js` → `SUGGEST_ENDPOINT`): si algún día se configura un
  servidor (Firebase, Google Apps Script, Formspree…), el botón "Enviar" hace un `POST` con el mismo JSON.
  Vacío por defecto: no se envía nada a ningún lado sin que el usuario lo comparta.

## Experiencia del usuario

- En el detalle de una ruta: botón **"Sugerir corrección"** → abre el editor con el trazado actual cargado.
- En la pestaña Rutas: botón **"Sugerir una ruta nueva"** → editor vacío, con opción de copiar otra ruta como plantilla.
- Editor sobre el mapa (barra inferior con herramientas):
  - Tocar el mapa añade un punto al final del recorrido.
  - **Seguir calles** (activado por defecto): el tramo nuevo se traza por la red de calles de OpenStreetMap
    entre el último punto y el toque. Apagado, va en línea recta.
  - Arrastrar un punto lo mueve; los puntos fantasma (a mitad de cada tramo) se arrastran para insertar uno nuevo.
  - Tocar un punto lo selecciona; se puede borrar o **cortar el trazado desde ahí**.
  - Deshacer / Rehacer, invertir sentido, borrar todo, volver a la plantilla.
  - La plantilla original queda visible en gris punteado para comparar.
  - Contador de km y de puntos. Con plantillas largas, los puntos solo se muestran al acercar el mapa
    (rendimiento en teléfonos).
- Formulario: tipo de sugerencia, código, nombre, empresa (opcional), "¿es circular?", comentario. Sin datos personales.
- Al terminar: **Compartir enlace**, **Copiar enlace**, **Descargar archivo** (y **Enviar** si hay servidor).
- "Mis sugerencias": lista de borradores y enviadas guardadas en el teléfono, para retomarlas.

## Revisión (mantenedor)

- Abrir un enlace `#sug=…` muestra la sugerencia en modo revisión: línea sugerida encima de la actual,
  con km de diferencia y porcentaje del recorrido que coincide.
- `py -3 tools/apply_suggestion.py <archivo.json | enlace>` valida la sugerencia y la guarda en
  `data/raw/community.json`. Luego `py -3 tools/build_data.py` regenera `data/routes.json`:
  - corrección → reemplaza el trazado de esa ruta y añade una nota "Trazado corregido por la comunidad";
  - ruta nueva → se agrega como ruta aproximada con fuente "Comunidad";
  - ruta que ya no opera → se marca con un aviso (no se borra sin confirmar con el operador).

## Formato de la sugerencia (v1)

```json
{
  "type": "cupo-suggestion", "v": 1,
  "id": "s-k3j9x2", "created": "2026-12-17T15:00:00.000Z",
  "kind": "fix | new | gone",
  "routeId": "17", "dataVersion": "2026-12-17",
  "code": "17", "name": "Café Madrid – INEM – El Porvenir", "company": "",
  "loop": true, "comment": "Ahora entra por la Cl 105 hasta la Kr 5",
  "coords": [[7.08089, -73.13477], ...]
}
```

En el enlace, `coords` va codificado como polilínea (precisión 5) y el JSON en base64url.
Límite: 3000 puntos después de simplificar a 5 m.

## Archivos

- `js/suggest-core.js` — funciones puras (validación, codificación, simplificación, comparación). Con tests en Node.
- `js/suggest.js` — editor en el mapa, formulario, borradores, compartir, modo revisión.
- `js/config.js` — `SUGGEST_ENDPOINT` (vacío).
- `js/mapview.js` — permite que el editor tome los toques del mapa.
- `tools/apply_suggestion.py`, `data/raw/community.json`, cambios en `tools/build_data.py`.

## Fuera de la v1 (necesita servidor)

Ver las sugerencias de otros en tiempo real, votar/confirmar sugerencias, moderación y cuentas.
La opción más simple con el stack actual sería Firebase (Firestore + reglas de seguridad + App Check).
