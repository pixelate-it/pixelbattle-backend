package service

import (
	"context"
	"sync"
	"time"

	"github.com/pixelate-it/pixelbattle-backend/internal/models"
	"github.com/pixelate-it/pixelbattle-backend/internal/repository"
)

type CanvasService struct {
	repo   *repository.Repository
	mu     sync.RWMutex
	
	Width  int
	Height int

	colors []byte              
	pixels map[int32]models.PixelMetadata
	
	changes map[int32]struct{}
}

func NewCanvasService(repo *repository.Repository, w, h int) *CanvasService {
	return &CanvasService{
		repo:    repo,
		Width:   w,
		Height:  h,
		colors:  make([]byte, w*h*3),
		pixels:  make(map[int32]models.PixelMetadata),
		changes: make(map[int32]struct{}),
	}
}

func (s *CanvasService) getPixelFull(id int32) models.Pixel {
	idx := int(id) * 3
	color := int32(s.colors[idx])<<16 | int32(s.colors[idx+1])<<8 | int32(s.colors[idx+2])
	
	data := s.pixels[id]
	
	return models.Pixel{
		ID:     id,
		Color:  color,
		Author: data.Author,
		Tag:    data.Tag,
	}
}

func (s *CanvasService) Init(ctx context.Context) error {
	pixels, err := s.repo.FetchAllPixels(ctx)
	if err != nil {
		return err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	for _, p := range pixels {
		s.applyPixelToMemory(p)
	}
	return nil
}

// Аналог твоего syncInterval
func (s *CanvasService) StartSync(interval time.Duration) {
	ticker := time.NewTicker(interval)
	go func() {
		for range ticker.C {
			s.Sync()
		}
	}()
}

func (s *CanvasService) Sync() {
	s.mu.Lock()
	if len(s.changes) == 0 {
		s.mu.Unlock()
		return
	}

	// Копируем измененные данные для записи в БД
	updates := make([]models.Pixel, 0, len(s.changes))
	for id := range s.changes {
		updates = append(updates, s.getPixelFull(id))
	}
	
	s.changes = make(map[int32]struct{}) // Очищаем изменения
	s.mu.Unlock()

	// Выполняем BulkUpdate без блокировки основного сервиса
	s.repo.BulkUpdatePixels(context.Background(), updates)
}

func (s *CanvasService) SetPixel(p models.Pixel) {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.applyPixelToMemory(p)
	s.changes[p.ID] = struct{}{}
}

func (s *CanvasService) applyPixelToMemory(p models.Pixel) {
	idx := int(p.ID) * 3
	s.colors[idx] = byte(p.Color >> 16)   // R
	s.colors[idx+1] = byte(p.Color >> 8)  // G
	s.colors[idx+2] = byte(p.Color)       // B
	
	s.pixels[p.ID] = models.PixelMetadata{
		Author: p.Author,
		Tag:    p.Tag,
	}
}

func (s *CanvasService) GetRawColors() []byte {
    s.mu.RLock()
    defer s.mu.RUnlock()
    
    dest := make([]byte, len(s.colors))
    copy(dest, s.colors)
    return dest
}