package nouride

// Usage is the token accounting Nouride reports for one turn.
type Usage struct {
	Input      int64
	Output     int64
	CacheRead  int64
	CacheWrite int64
	Model      string
}

const maxCount = 1 << 40

func parseTurnUsage(data map[string]any) *Usage {
	if data == nil {
		return nil
	}
	num := func(k string) int64 {
		f, ok := data[k].(float64)
		if !ok || f < 0 || f > maxCount {
			return 0
		}
		return int64(f)
	}
	u := &Usage{
		Input:      num("inputTokens"),
		Output:     num("outputTokens"),
		CacheRead:  num("cachedInputTokens"),
		CacheWrite: num("cacheCreationInputTokens"),
	}
	if u.Input == 0 && u.Output == 0 {
		return nil
	}
	if m, ok := data["model"].(string); ok && len(m) <= 100 {
		u.Model = m
	}
	return u
}
