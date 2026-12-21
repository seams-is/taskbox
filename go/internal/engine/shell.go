package engine

import "encoding/json"

// What the background process reads of the engine beyond a step and the views (src/engine/index.ts's exports the
// shell imports).

// NameOf is a machine's name for display: this one's, a paired one's, or its id.
func NameOf(m *Model, id string) string { return nameOf(m, id) }

// BusyWith is how many items and services are under way or open.
func BusyWith(m *Model) int { return busyWith(m) }

// MemoryGB is what running VMs and host work take of this Mac's VM budget (computed.ts load).
func MemoryGB(m *Model) float64 { return load(m).MemoryGB }

// VMBudgetGB is what VMs may take of ramGB: the RAM less the host's reserve.
func VMBudgetGB(ramGB float64) float64 { return vmBudgetGB(ramGB) }

// IsCode is whether v is one of CODES.
func IsCode(v string) bool { return has(CODES, v) }

// IDsOf is each name a state saved before machine ids used for a machine, to its id (migrate.ts idsOf); nil when
// the state names machines by id already.
func IDsOf(raw []byte, selfID string) map[string]string {
	var m saved
	if json.Unmarshal(raw, &m) != nil || m.Peers.Len() == 0 && m.Machines != nil {
		return nil
	}
	var top Map[json.RawMessage]
	if json.Unmarshal(raw, &top) != nil || !top.Has("peers") {
		return nil
	}
	return idsOf(m.Self.Name, &m.Peers, selfID)
}

// WarmUnwanted is why no warm VM should be there now, or "" (the engine's own rule, for hub.ts keepWarm).
func WarmUnwanted(m *Model) string { return warmUnwanted(m) }
