# TracerNest Logger — Go `slog` Integration (`integrations/go/v2`)

Zero-dependency Go `log/slog.Handler` that ships structured application logs non-blockingly in background batches to a TracerNest server via `POST /api/logs/ingest`.

## Installation

```bash
go get github.com/ankit-kumar-khandelwal/tracernest-logger/integrations/go/v2@v2.1.7
```

## Quick Start

```go
package main

import (
	"log/slog"

	tracernest "github.com/ankit-kumar-khandelwal/tracernest-logger/integrations/go/v2"
)

func main() {
	h := tracernest.NewHandler(tracernest.Config{
		Endpoint: "http://127.0.0.1:4321/tracernest-logger/api/logs/ingest",
		APIKey:   "your-32-char-master-key",
		Service:  "billing-service",
	})
	defer h.Close()

	logger := slog.New(h)
	logger.Info("invoice created", "invoiceId", "inv_123")
}
```
