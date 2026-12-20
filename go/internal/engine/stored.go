package engine

import "slices"

// StoredModel is what the shell writes to disk: the stored dimensions only. Facts, peers' reads and items'
// progress are left out.
type StoredModel struct {
	Self      Self          `json:"self"`
	Install   InstallRec    `json:"install"`
	Admission AdmissionRec  `json:"admission"`
	Items     Map[*Item]    `json:"items"`
	Services  Map[*Service] `json:"services"`
	Warm      Map[*Warm]    `json:"warm"`
	Machines  Map[*Machine] `json:"machines"`
	Settings  Settings      `json:"settings"`
}

// Stored is a copy of what the shell saves of m.
func Stored(m *Model) *StoredModel {
	c := m.Clone()
	for i := range c.Items.Values() {
		i.Progress = nil
	}
	for p := range c.Machines.Values() {
		p.Read = nil
	}
	return &StoredModel{c.Self, c.Install, c.Admission, c.Items, c.Services, c.Warm, c.Machines, c.Settings}
}

// sameStored is whether what Stored keeps of a and b is the same, compared in place with no copy.
func sameStored(a, b *Model) bool {
	return a.Self == b.Self && a.Admission == b.Admission && sameInstall(&a.Install, &b.Install) && sameSettings(&a.Settings, &b.Settings) &&
		sameMap(&a.Items, &b.Items, sameItem) && sameMap(&a.Services, &b.Services, sameService) &&
		sameMap(&a.Warm, &b.Warm, func(x, y *Warm) bool { return *x == *y }) && sameMap(&a.Machines, &b.Machines, sameMachine)
}

func sameMap[V any](a, b *Map[V], eq func(x, y V) bool) bool {
	if a.Len() != b.Len() {
		return false
	}
	for k, x := range a.All() {
		y, ok := b.Get(k)
		if !ok || !eq(x, y) {
			return false
		}
	}
	return true
}

func eqp[T comparable](a, b *T) bool { return a == b || (a != nil && b != nil && *a == *b) }

func sameSpec(a, b ItemSpec) bool {
	if !eqp(a.Rank, b.Rank) {
		return false
	}
	a.Rank, b.Rank = nil, nil
	return a == b
}

func sameItem(a, b *Item) bool {
	if a == b {
		return true
	}
	if !sameSpec(a.ItemSpec, b.ItemSpec) || !eqp(a.Lease, b.Lease) || !eqp(a.Deadline, b.Deadline) || !eqp(a.StartedAt, b.StartedAt) || !eqp(a.Ending, b.Ending) || !eqp(a.NoRoom, b.NoRoom) {
		return false
	}
	x, y := *a, *b
	x.ItemSpec, y.ItemSpec = ItemSpec{}, ItemSpec{}
	x.Lease, x.Deadline, x.StartedAt, x.Ending, x.NoRoom, x.Progress = nil, nil, nil, nil, nil, nil
	y.Lease, y.Deadline, y.StartedAt, y.Ending, y.NoRoom, y.Progress = nil, nil, nil, nil, nil, nil
	return x == y
}

func sameService(a, b *Service) bool {
	if a == b {
		return true
	}
	if !eqp(a.Counted, b.Counted) || !eqp(a.Lease, b.Lease) || !eqp(a.CheckedAt, b.CheckedAt) || !eqp(a.Ending, b.Ending) {
		return false
	}
	x, y := *a, *b
	x.Counted, x.Lease, x.CheckedAt, x.Ending = nil, nil, nil, nil
	y.Counted, y.Lease, y.CheckedAt, y.Ending = nil, nil, nil, nil
	return x == y
}

func sameMachine(a, b *Machine) bool {
	if a == b {
		return true
	}
	if !eqp(a.CodeSince, b.CodeSince) || !slices.Equal(a.Told, b.Told) || (a.Told == nil) != (b.Told == nil) {
		return false
	}
	x, y := *a, *b
	x.CodeSince, x.Told, x.Read = nil, nil, nil
	y.CodeSince, y.Told, y.Read = nil, nil, nil
	return x == y
}

func sameInstall(a, b *InstallRec) bool {
	if a.State != b.State || a.Version != b.Version || !eqp(a.Account, b.Account) || !eqp(a.Removal, b.Removal) {
		return false
	}
	for i := range a.Setup {
		if a.Setup[i].State != b.Setup[i].State || !eqp(a.Setup[i].Detail, b.Setup[i].Detail) {
			return false
		}
	}
	return true
}

func sameNeed(a, b *NeedRec) bool {
	return a.State == b.State && a.Org == b.Org && a.ConnectFailed == b.ConnectFailed && eqp(a.Detail, b.Detail) && eqp(a.At, b.At) && eqp(a.Attempt, b.Attempt) && eqp(a.Until, b.Until) && eqp(a.Last, b.Last)
}

func sameSettings(a, b *Settings) bool {
	return a.Offers == b.Offers && a.Caps == b.Caps && eqp(a.WholeMac, b.WholeMac) && eqp(a.Export, b.Export) && sameNeed(&a.Needs.Tools, &b.Needs.Tools) && sameNeed(&a.Needs.Github, &b.Needs.Github)
}
