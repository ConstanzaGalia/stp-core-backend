import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CreateGroupProgramDto,
  EnrollGroupProgramDto,
  GroupProgramSlotInputDto,
  PlaceGroupProgramAthletesDto,
  ReplaceGroupProgramSlotsDto,
} from './dto/group-program.dto';

describe('group-program DTOs', () => {
  it('convierte weeksCount y sessionsPerWeek string a número', async () => {
    const dto = plainToInstance(CreateGroupProgramDto, {
      name: 'Adaptación 1',
      weeksCount: '4',
      sessionsPerWeek: '3',
      trainingDays: ['0', '2', '4'],
    });
    const errors = await validate(dto);
    expect(errors).toEqual([]);
    expect(dto.weeksCount).toBe(4);
    expect(dto.sessionsPerWeek).toBe(3);
    expect(dto.trainingDays).toEqual([0, 2, 4]);
  });

  it('acepta slots sin dayOfWeek ni notes nulos', async () => {
    const dto = plainToInstance(ReplaceGroupProgramSlotsDto, {
      slots: [
        {
          weekIndex: '1',
          sessionOrdinal: '2',
          workoutTemplateId: '11111111-1111-4111-8111-111111111111',
          weekType: 'carga',
        },
      ],
    });
    const errors = await validate(dto);
    expect(errors).toEqual([]);
    expect(dto.slots[0].weekIndex).toBe(1);
    expect(dto.slots[0].sessionOrdinal).toBe(2);
  });

  it('acepta dayOfWeek y notes en null', async () => {
    const slot = plainToInstance(GroupProgramSlotInputDto, {
      weekIndex: 1,
      sessionOrdinal: 1,
      workoutTemplateId: '11111111-1111-4111-8111-111111111111',
      dayOfWeek: null,
      notes: null,
    });
    const errors = await validate(slot);
    expect(errors).toEqual([]);
  });

  it('acepta startDate en enroll con forbidNonWhitelisted', async () => {
    const dto = plainToInstance(EnrollGroupProgramDto, {
      athleteIds: ['11111111-1111-4111-8111-111111111111'],
      trainingDays: [0, 2, 4],
      startDate: '2026-12-16',
    });
    const errors = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    expect(errors).toEqual([]);
    expect(dto.startDate).toBe('2026-12-16');
  });

  it('rechaza athleteIds que no son UUID', async () => {
    const dto = plainToInstance(EnrollGroupProgramDto, {
      athleteIds: ['not-a-uuid'],
      trainingDays: [0, 2, 4],
    });
    const errors = await validate(dto);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('ignora fromProgramId vacío en placements', async () => {
    const dto = plainToInstance(PlaceGroupProgramAthletesDto, {
      athletes: [{ athleteId: '11111111-1111-4111-8111-111111111111', fromProgramId: '' }],
    });
    const errors = await validate(dto);
    expect(errors).toEqual([]);
  });

  it('acepta fecha y días en placements con forbidNonWhitelisted', async () => {
    const dto = plainToInstance(PlaceGroupProgramAthletesDto, {
      athletes: [{ athleteId: '11111111-1111-4111-8111-111111111111' }],
      startDate: '2026-12-21',
      trainingDays: ['0', '2', '4'],
      perAthlete: [
        {
          athleteId: '11111111-1111-4111-8111-111111111111',
          trainingDays: ['1', '3', '5'],
        },
      ],
    });
    const errors = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    expect(errors).toEqual([]);
    expect(dto.trainingDays).toEqual([0, 2, 4]);
    expect(dto.perAthlete?.[0].trainingDays).toEqual([1, 3, 5]);
  });
});
