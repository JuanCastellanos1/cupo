# Conectar Cupo a Supabase (sugerencias + panel de admin)

Al terminar estos pasos:

- Las sugerencias que la gente dibuja llegan solas a tu base de datos (el enlace y el archivo siguen como respaldo).
- Tú las revisas en `admin.html`, con tu cuenta de Google, y las aceptas o rechazas.
- Lo que aceptas aparece en Cupo para todos al recargar la página, sin redesplegar.

## Por qué el panel es seguro

`admin.html` no tiene enlace desde la app y le pide a Google que no la indexe, pero **eso no es lo que la protege**.
La protección está en la base de datos ([`supabase/schema.sql`](../supabase/schema.sql)):

| Quién | Puede |
|---|---|
| Cualquier visitante (clave pública) | Enviar una sugerencia nueva, que siempre entra como *pendiente*. Ver las **aceptadas**, solo los campos que muestra la app. |
| Otra persona que entre con su Google | Lo mismo que un visitante. No ve las pendientes, ni tus notas, ni puede aprobar nada. |
| Tu cuenta (en `private.admins`) | Ver todas, aceptar, rechazar, volver a pendiente y borrar. |

Además, la base de datos rechaza recorridos fuera del área metropolitana, textos demasiado largos y más de
1000 sugerencias pendientes a la vez (antispam). La prueba automática está en `supabase/schema-check.mjs`.

## Pasos (una sola vez, unos 20 minutos)

### 1. Crear el proyecto
1. Entra a <https://supabase.com>, crea una cuenta y luego **New project** (plan Free).
   Región: la más cercana a Colombia (São Paulo o us-east).
2. Guarda la contraseña de la base de datos en tu gestor de contraseñas. Cupo no la necesita.

### 2. Crear la tabla y las reglas
1. En el proyecto: **SQL Editor › New query**.
2. Pega todo el contenido de `supabase/schema.sql` y pulsa **Run**. Debe decir *Success*.

### 3. Poner la URL y la clave pública en Cupo
1. **Project Settings › API Keys** (o *Data API*): copia la **Project URL** y la clave **publishable**
   (`sb_publishable_…`; si tu proyecto muestra la antigua, sirve la **anon**).
2. Pégalas en `js/config.js`:
   ```js
   export const SUPABASE_URL = 'https://xxxx.supabase.co';
   export const SUPABASE_KEY = 'sb_publishable_...';
   ```
   Esta clave es pública a propósito: va en el código de la página.
   **Nunca** pongas ahí la clave *secret* ni la *service_role*.

### 4. Activar el inicio de sesión con Google
1. En <https://console.cloud.google.com>: crea un proyecto y luego **APIs y servicios › Pantalla de consentimiento
   de OAuth** (tipo *Externo*, con tu correo).
2. **Credenciales › Crear credenciales › ID de cliente de OAuth › Aplicación web**.
   En *URI de redireccionamiento autorizados* pon `https://xxxx.supabase.co/auth/v1/callback` (con tu Project URL).
3. Copia el *ID de cliente* y el *secreto*. En Supabase: **Authentication › Sign In / Providers › Google**:
   actívalo y pégalos. El secreto de Google va **solo** ahí, nunca en el código.
4. **Authentication › URL Configuration**:
   - *Site URL*: la dirección pública de Cupo (por ejemplo `https://juancastellanos1.github.io/cupo/`).
   - *Redirect URLs*: añade `https://…/cupo/admin.html` y, para probar en tu computador, `http://localhost:8080/admin.html`.

### 5. Hacerte administrador
1. Abre `admin.html` (en el sitio publicado o en local) y pulsa **Entrar con Google**.
2. El panel dirá "Esta cuenta no tiene acceso" y te mostrará una línea SQL con tu id. Cópiala.
3. Pégala en **SQL Editor** y pulsa **Run**. Recarga el panel: ya ves las sugerencias.
4. **Cierra el registro**: en **Authentication › Sign In / Providers** desactiva *Allow new users to sign up*.
   Tu cuenta sigue funcionando y nadie más puede crear cuentas.

## Uso diario

- **Revisar:** abre `admin.html` y entra en **Pendientes**. Para cada sugerencia verás la ruta actual (gris
  punteado) y la propuesta (naranja), cuánto del trazado se mantiene y el comentario. Pulsa **Aceptar** o
  **Rechazar**. La *nota interna* solo la ves tú.
- **Aceptada:** se ve en Cupo para todos al recargar. Si te equivocas, pulsa **Volver a pendiente** y desaparece de la app.
- **Dejarla fija en los datos** (cuando quieras, por ejemplo una vez al mes):
  ```powershell
  py -3 tools/pull_accepted.py
  ```
  ```powershell
  py -3 tools/build_data.py
  ```
  Esto pasa las aceptadas a `data/raw/community.json` y `data/routes.json`. La app reconoce las que ya están
  integradas y no las aplica dos veces.

## Pausa del plan gratis

Supabase pausa un proyecto gratis tras una semana sin actividad en la base de datos. Cupo consulta las
aceptadas cada vez que alguien abre la app, así que con uso normal no pasa. Si pasa, te llega un correo y lo
reactivas desde el panel de Supabase. Mientras tanto, Cupo sigue funcionando con las rutas que ya trae.

## Volver a modo sin servidor

Deja `SUPABASE_URL` y `SUPABASE_KEY` vacíos en `js/config.js`. Las sugerencias se comparten otra vez por enlace o archivo.
