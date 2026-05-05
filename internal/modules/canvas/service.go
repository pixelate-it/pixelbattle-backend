package canvas

import (
	"context"
	"fmt"
	"sync"
)

type Service struct {
	repo *Repository

	width  int
	height int

	colors []byte
	pixels []PixelMetadata

	changes map[int32]struct{}
	mu      sync.RWMutex
}

func (s *Service) Init(ctx context.Context) error {
	pixels, err := s.repo.Fetch(ctx)
	if err != nil {
		return err
	}

	if len(pixels) != s.width*s.height {
		return fmt.Errorf("canvas size mismatch")
	}

	for _, p := range pixels {
		s.setPixelInternal(p)
	}

	return nil
}

func (s *Service) Sync(ctx context.Context) error {
	s.mu.Lock()

	if len(s.changes) == 0 {
		s.mu.Unlock()
		return nil
	}

	changes := s.changes
	s.changes = make(map[int32]struct{})

	updates := make([]Pixel, 0, len(changes))
	for id := range changes {
		updates = append(updates, s.getPixelUpdate(id))
	}

	s.mu.Unlock()

	return s.repo.BulkUpdate(ctx, updates)
}

func (s *Service) SetPixel(p Pixel) {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.setPixelInternal(p)
	s.changes[p.ID] = struct{}{}
}

func (s *Service) setPixelInternal(p Pixel) {
	idx := int(p.ID) * 3

	s.colors[idx] = byte(p.Color >> 16)
	s.colors[idx+1] = byte(p.Color >> 8)
	s.colors[idx+2] = byte(p.Color)

	s.pixels[p.ID] = PixelMetadata{
		Author: p.Author,
		Tag:    p.Tag,
	}
}
