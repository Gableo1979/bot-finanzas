# BOT FINANZAS AI

Motor asíncrono de arbitraje triangular para Binance Spot Testnet, con interfaz web estática y controles autenticados. No incluye ni permite trading real.

## Seguridad operativa

- `LIVE_TRADING=true` y `TRADING_MODE=live` abortan el arranque.
- El ejecutor automático está desactivado por defecto (`AUTO_EXECUTE=false`). Al habilitarlo, solamente puede enviar ciclos secuenciales a Testnet tras pasar los filtros; cualquier resultado incierto pausa el bot y exige conciliación, sin enviar una reversión ciega.
- Sin `USDT_ARS_RATE` el capital autorizado queda pendiente y el gestor de riesgo rechaza operaciones.
- El dashboard exige un token administrativo que se guarda solo en `sessionStorage`.
- Binance Testnet informa comisiones cero para esta cuenta; el análisis descuenta adicionalmente `SIMULATED_FEE_PERCENT` y `SLIPPAGE_PERCENT` en cada tramo.

## Local

```bash
chmod +x install.sh start.sh stop.sh
./install.sh
./start.sh
```

El instalador crea el entorno Python, instala dependencias y genera `BACKEND_AUTH_TOKEN` en `.env` si no existe. El backend queda en `http://localhost:8000` y el dashboard en `http://localhost:3000`.

Pruebas:

```bash
.venv/bin/python -m unittest discover -s tests -v
node scripts/binance-testnet-diagnostic.js
```

La segunda prueba envía una orden pequeña de compra ficticia a Testnet. No la ejecutes repetidamente.

## Arquitectura

- `backend/scanner.py`: un único consumidor WebSocket con reconexión y cola acotada para pares líquidos.
- `backend/strategy.py`: grafo dirigido bid/ask, ambos sentidos y evaluación triangular con costos.
- `backend/service.py`: supervisor, perfil de riesgo, conciliación de saldo, métricas y agentes lógicos.
- `backend/execution.py`: máquina de estados que impide reintentos ciegos de estados desconocidos.
- `backend/database.py`: SQLite local para desarrollo; `migrations/001_initial.sql` prepara PostgreSQL/Supabase.
- `index.html`: dashboard responsive sin secretos compilados.

## Bot-Hosting y Vercel

Usa Bot-Hosting para el backend Python y Vercel únicamente para esta interfaz estática. En Bot-Hosting configura el inicio:

```bash
pip install -r backend/requirements.txt && exec uvicorn backend.main:app --host 0.0.0.0 --port "$SERVER_PORT" --workers 1
```

Define todas las variables de `.env` en la pestaña **Environment** como secretas, activa un subdominio HTTPS y cambia `FRONTEND_URL` a la URL final de Vercel. En Vercel no configures claves de Binance, Supabase service-role ni `BACKEND_AUTH_TOKEN`.

El plan Free de Bot-Hosting publicado actualmente tiene 256 MB, 25% de CPU, 512 MB de almacenamiento y exige renovación manual cada cuatro días. Por eso no puede cubrir 168 horas sin renovar una vez antes del día 4. El proveedor documenta Python, FastAPI, HTTPS, variables secretas y API de despliegue, pero la conectividad WebSocket saliente hacia Binance debe verificarse tras desplegar mediante `/health` y los logs.

## Supabase

Crea un proyecto, abre **SQL Editor** y ejecuta `migrations/001_initial.sql`. Después carga `SUPABASE_URL` y `SUPABASE_SERVICE_ROLE_KEY` solo en el backend. La aplicación actual usa SQLite hasta que se configure el adaptador de producción; no expongas nunca la service-role al navegador.

## Límites

El arbitraje no garantiza beneficios. Las tres órdenes no son atómicas: cambios de libro, redondeos, ejecución parcial y latencia pueden convertir una oportunidad estimada en pérdida. Testnet no representa las comisiones, profundidad ni ejecución del mercado real.
