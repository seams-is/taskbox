package engine

import (
	"bytes"
	"encoding/json"
	"fmt"
	"iter"
	"slices"
	"strconv"
)

// Map is a string-keyed map that keeps its keys in the order a JavaScript object does: keys that read as array
// indexes first, in numeric order, then the rest in the order they were added. The engine walks items, services,
// warm VMs and machines in that order, as the TypeScript engine does, so effects and cascades come out the same.
// The zero Map is empty and ready to use.
type Map[V any] struct {
	keys []string
	m    map[string]V
}

// isIndex is whether a key is one JavaScript orders as an array index: 0 to 2^32-2, written canonically.
func isIndex(k string) bool {
	if k == "" || len(k) > 10 || (k[0] == '0' && len(k) > 1) {
		return false
	}
	for i := 0; i < len(k); i++ {
		if k[i] < '0' || k[i] > '9' {
			return false
		}
	}
	n, err := strconv.ParseUint(k, 10, 64)
	return err == nil && n < 1<<32-1
}

func (o *Map[V]) Len() int { return len(o.keys) }

func (o *Map[V]) Get(k string) (V, bool) {
	v, ok := o.m[k]
	return v, ok
}

// At is the value at k, or V's zero value.
func (o *Map[V]) At(k string) V { return o.m[k] }

func (o *Map[V]) Has(k string) bool {
	_, ok := o.m[k]
	return ok
}

func (o *Map[V]) Set(k string, v V) {
	if o.m == nil {
		o.m = make(map[string]V)
	}
	if _, ok := o.m[k]; !ok {
		if isIndex(k) {
			n, _ := strconv.ParseUint(k, 10, 64)
			at := 0
			for at < len(o.keys) && isIndex(o.keys[at]) {
				if x, _ := strconv.ParseUint(o.keys[at], 10, 64); x > n {
					break
				}
				at++
			}
			o.keys = slices.Insert(o.keys, at, k)
		} else {
			o.keys = append(o.keys, k)
		}
	}
	o.m[k] = v
}

func (o *Map[V]) Delete(k string) {
	if _, ok := o.m[k]; !ok {
		return
	}
	delete(o.m, k)
	o.keys = slices.DeleteFunc(o.keys, func(x string) bool { return x == k })
}

// DeleteAll removes every key in ks, in one pass.
func (o *Map[V]) DeleteAll(ks []string) {
	if len(ks) == 0 {
		return
	}
	gone := make(map[string]bool, len(ks))
	for _, k := range ks {
		if _, ok := o.m[k]; ok {
			gone[k] = true
			delete(o.m, k)
		}
	}
	o.keys = slices.DeleteFunc(o.keys, func(x string) bool { return gone[x] })
}

// Keys is the keys in order. The slice is the map's own: don't change it.
func (o *Map[V]) Keys() []string { return o.keys }

// All walks the keys and values in order. Values may change as it walks; keys mustn't be added or removed.
func (o *Map[V]) All() iter.Seq2[string, V] {
	return func(yield func(string, V) bool) {
		for _, k := range o.keys {
			if !yield(k, o.m[k]) {
				return
			}
		}
	}
}

// Values walks the values in order, as All does.
func (o *Map[V]) Values() iter.Seq[V] {
	return func(yield func(V) bool) {
		for _, k := range o.keys {
			if !yield(o.m[k]) {
				return
			}
		}
	}
}

// Clone copies the map, each value through f.
func (o *Map[V]) Clone(f func(V) V) Map[V] {
	out := Map[V]{keys: slices.Clone(o.keys), m: make(map[string]V, len(o.m))}
	for k, v := range o.m {
		out.m[k] = f(v)
	}
	return out
}

func (o Map[V]) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, k := range o.keys {
		if i > 0 {
			b.WriteByte(',')
		}
		kb, _ := json.Marshal(k)
		b.Write(kb)
		b.WriteByte(':')
		vb, err := json.Marshal(o.m[k])
		if err != nil {
			return nil, err
		}
		b.Write(vb)
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

func (o *Map[V]) UnmarshalJSON(data []byte) error {
	*o = Map[V]{}
	if string(data) == "null" {
		return nil
	}
	d := json.NewDecoder(bytes.NewReader(data))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return fmt.Errorf("engine: a map must be a JSON object")
	}
	for d.More() {
		t, err := d.Token()
		if err != nil {
			return err
		}
		var v V
		if err := d.Decode(&v); err != nil {
			return err
		}
		o.Set(t.(string), v)
	}
	_, err := d.Token()
	return err
}
