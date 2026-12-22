# folder-hub: claude-mem entre varios PCs sin servidor ni suscripción

Estado: en uso en un PC (Linux/WSL); macOS sin probar. Base analizada: commit `5fbbec0` (v17.18.1), licencia Apache-2.0.

## 1. Requisitos

- Como usuario con varios PCs, quiero que lo que aprende claude-mem en uno aparezca en los demás.
- Sin suscripción y sin mantener un servidor: solo una carpeta que ya se sincroniza (OneDrive, Syncthing, Dropbox).
- Ningún recuerdo ni imagen se envía a cmem.ai.
- Las capturas que devuelven las herramientas se conservan y se abren en todos los PCs.
- Trabajar sin red en dos PCs a la vez no pierde ni duplica nada.
- El cliente de claude-mem no se modifica, para seguir recibiendo versiones oficiales.

Fuera de alcance: el visor web alojado, equipos (TeamBrain) y avisos en tiempo real.

## 2. Qué hace el código actual

| Pieza | Dónde | Dato útil |
|---|---|---|
| Subida | `src/services/sync/CloudSync.ts` | La base de datos es la cola (`synced_at IS NULL`). `POST /v1/sync/ops` |
| Bajada | `src/services/sync/SyncClient.ts` | `GET /v1/sync/changes?since=N`, cada 30 s con sesión activa |
| Aplicación | `src/services/sync/SyncApply.ts` | Una transacción por página, idempotente. Si cambia `epoch`, relee desde 0 |
| URL del hub | `src/shared/cloud-sync-hub-url.ts` | Acepta cualquier HTTPS, y HTTP solo en loopback |
| Servidor | `services/sync-api` | Hub completo: Bun y Postgres. Delega el token en `TOKEN_VERIFY_URL` y exige un "projector" para confirmar cada subida |

La suscripción se comprueba en el servidor de cmem.ai, no en el cliente. Usar un hub propio no se salta ningún control: no se usa su servicio.

Cada fila tiene un único PC de origen y una revisión creciente. Por eso el orden entre PCs no afecta a observaciones, resúmenes ni prompts. Solo depende del orden la mutación `remap_project` (ver riesgos).

## 3. Diseño

```
PC 1                                       PC 2
claude-mem (oficial)                       claude-mem (oficial)
   | http://127.0.0.1                         | http://127.0.0.1
folder-hub + SQLite local                  folder-hub + SQLite local
   |                                          |
   +---- carpeta sincronizada ----------------+
         ops/<pc-1>/0000000001.json
         ops/<pc-2>/0000000001.json
         media/<id>/{viewer.webp, llm.webp, descriptor.json}
```

- **Un fichero por subida, escrito una vez, en la carpeta de su PC.** Ningún fichero tiene dos escritores, así que no hay copias en conflicto.
- **La base SQLite nunca está en la carpeta sincronizada.** El número de orden (`seq`) es local a cada PC.
- **Los ficheros de cada PC se leen en orden.** Si falta el 3, el 4 espera y `status` lo muestra en `waiting`.
- **Si se pierde el estado local,** se reconstruye desde la carpeta con otro `epoch`; el cliente relee y no duplica.
- **Validación:** se reutiliza `parseCanonicalOperation` de `sync-api` (hash, tamaño, origen).

### Imágenes

- **Qué se guarda:** PNG, JPEG y WebP que devuelve una herramienta (captura del navegador, `Read` de una imagen), hasta cuatro por evento. Las imágenes pegadas en el prompt no se capturan.
- **Cuándo aparece en otro PC:** cuando algún recuerdo la referencia. El fichero se copia siempre, pero sin esa referencia el otro PC no la muestra.
- **Cómo se evita cmem.ai:** el cliente sube a `CMEM_PRO_ORIGIN` (variable de entorno, por defecto `https://cmem.ai`). Se apunta a folder-hub, que implementa `/api/observation-media`.
- **Fallo seguro:** la captura está en `false` en `settings.json` y en `true` en el mismo bloque de entorno que `CMEM_PRO_ORIGIN`. Un worker sin ese entorno no captura, en vez de enviar a cmem.ai.
- **Orden de llegada:** se comprueba el SHA-256 en cada lectura; hasta que coincide, el cliente la ve como pendiente y reintenta.
- **Borrado:** queda la marca `deleted` para que una subida tardía no la recupere.

### Alternativas

| Opción | A favor | En contra |
|---|---|---|
| **A. folder-hub (elegida)** | Sin servidor ni coste; cliente intacto | Un proceso más por PC; la carpeta crece |
| B. Autoalojar `sync-api` | Casi todo el código existe; orden global | Postgres, HTTPS y un equipo encendido; hay que añadir token propio y quitar el projector |
| C. Poner `~/.claude-mem` en la carpeta | Ninguna línea de código | SQLite en WAL sincronizado por ficheros: riesgo de corrupción |

## 4. Configuración del cliente

| Ajuste en `settings.json` | Valor | Motivo |
|---|---|---|
| `CLAUDE_MEM_CLOUD_SYNC_HUB_URL` | `http://127.0.0.1:37900` | El hub local |
| `CLAUDE_MEM_CLOUD_SYNC_TOKEN` y `_USER_ID` | Valores propios, no de cmem.ai | Activan la sincronización |
| `CLAUDE_MEM_CLOUD_SYNC_WS` | `false` | Evita intentos de tiempo real |
| `CLAUDE_MEM_MEDIA_CAPTURE_ENABLED` | `false` | Fallo seguro; el entorno lo pone en `true` (ver Imágenes). No activar «Keep images» en el visor: rompe esa garantía |
| `CLAUDE_MEM_PROJECT_NAME_SOURCE` | `git-remote` | Por defecto usa el nombre de la carpeta, que puede variar entre PCs |
| `CLAUDE_MEM_REDACT_ENABLED` y `_GENERIC_ENABLED` | `true` | La redacción de secretos viene desactivada |
| `CLAUDE_MEM_AUTO_UPDATE` | `false` | Fija la versión probada |
| `CLAUDE_MEM_QUOTA_THRESHOLD_FIVE_HOUR` | `0.80` | El resumidor usa el plan de Claude; por defecto para al 95 % |
| `CLAUDE_MEM_WORK_VIEW_AUTO_REFRESH` | `false` | Evita llamadas periódicas al modelo |
| `CLAUDE_MEM_HOOK_HANDOFF_TIMEOUT_MS` | `2000` | Con 250 ms se avisó de un evento omitido al enviar una imagen |

`install.ts` escribe todo esto, con copia previa. `npx claude-mem install` vacía los tres ajustes de sincronización: después hay que repetir `install.ts`.

La telemetría se apaga en `~/.claude-mem/telemetry.json`.

## 5. Implementación

1. **Prototipo (hecho):** `services/folder-hub`, con las clases reales del cliente sobre bases separadas.
2. **Uso real en un PC (hecho):** `install.ts` (systemd o launchd). Probado con Claude Code, Antigravity y un segundo worker aislado sobre una copia de la carpeta.
3. **Dos PCs reales** con la carpeta sincronizada, incluido trabajo sin red en ambos.
4. **Diagnóstico:** `folder-hub doctor` con PCs vistos, ficheros en espera y copias en conflicto.
5. **Compactación,** solo si el tamaño de la carpeta lo pide.

## 6. Riesgos

- **Texto en claro:** la carpeta contiene los prompts completos y las imágenes. Quien acceda a ella los lee.
- **Cambio de protocolo:** claude-mem publica muy a menudo. La prueba de `folder-hub` debe pasar antes de actualizar; conviene fijar versión con `CLAUDE_MEM_AUTO_UPDATE=false`.
- **`remap_project`:** afecta a las filas ya presentes. Si dos PCs trabajan sin red, una fila puede quedar con el nombre de proyecto antiguo en uno de ellos. No se pierde el recuerdo. Al importar se ordena por fecha, lo que reduce el caso pero no lo elimina.
- **Historial previo:** claude-mem no sube lo guardado antes de su versión 13.12.0; se mueve con exportar e importar.
- **Crecimiento:** cada subida crea un fichero y no se borra ninguno.
