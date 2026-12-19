import { GroupProgramService } from './group-program.service';
import { PlaceGroupProgramAthletesDto } from './dto/group-program.dto';

describe('GroupProgramService.placeAthletes', () => {
  function buildService() {
    const enrollRepo = {
      findOne: jest.fn(),
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const service: any = Object.create(GroupProgramService.prototype);
    service.enrollRepo = enrollRepo;
    service.requireProgram = jest.fn().mockResolvedValue({
      id: 'target',
      trainingDays: [0, 2, 4],
      sessionsPerWeek: 3,
    });
    service.enrollAthletes = jest.fn().mockResolvedValue({});
    service.transferAthlete = jest.fn().mockResolvedValue({});
    service.autoPublishWeeksWithSlots = jest
      .fn()
      .mockResolvedValue({ publishedWeeks: 2, failedSessions: 0 });
    service.getProgramDetail = jest.fn().mockResolvedValue({ id: 'target', enrollments: [] });
    return { service, enrollRepo };
  }

  it('inscribe, transfiere y omite en un lote mixto', async () => {
    const { service, enrollRepo } = buildService();
    enrollRepo.findOne
      .mockResolvedValueOnce(null) // a1 sin plan
      .mockResolvedValueOnce({ programId: 'source', athleteId: 'a2', status: 'active' }) // a2
      .mockResolvedValueOnce({ programId: 'target', athleteId: 'a3', status: 'active' }); // a3 ya en destino

    const dto = Object.assign(new PlaceGroupProgramAthletesDto(), {
      athletes: [
        { athleteId: 'a1' },
        { athleteId: 'a2', fromProgramId: 'source' },
        { athleteId: 'a3', fromProgramId: 'other' },
      ],
    });

    const result = await service.placeAthletes(
      'company-1',
      'target',
      dto,
      { id: 'coach' },
    );

    expect(service.enrollAthletes).toHaveBeenCalledTimes(1);
    expect(service.enrollAthletes).toHaveBeenCalledWith(
      'company-1',
      'target',
      { athleteIds: ['a1'], trainingDays: [0, 2, 4] },
      expect.anything(),
      { skipAutoPublish: true },
    );
    expect(service.transferAthlete).toHaveBeenCalledTimes(1);
    expect(service.transferAthlete).toHaveBeenCalledWith(
      'company-1',
      'source',
      'a2',
      { targetProgramId: 'target', trainingDays: [0, 2, 4] },
      expect.anything(),
      { skipAutoPublish: true },
    );
    expect(service.autoPublishWeeksWithSlots).toHaveBeenCalledWith(
      'company-1',
      'target',
      expect.anything(),
    );
    expect(result).toMatchObject({
      enrolled: 1,
      transferred: 1,
      skipped: 1,
      errors: [],
      publishedWeeks: 2,
      failedSessions: 0,
    });
  });

  it('acumula error por alumno sin cortar el lote', async () => {
    const { service, enrollRepo } = buildService();
    enrollRepo.findOne.mockResolvedValue(null);
    service.enrollAthletes
      .mockRejectedValueOnce(new Error('sin acceso'))
      .mockResolvedValueOnce({});

    const dto = Object.assign(new PlaceGroupProgramAthletesDto(), {
      athletes: [{ athleteId: 'bad' }, { athleteId: 'good' }],
    });

    const result = await service.placeAthletes(
      'company-1',
      'target',
      dto,
      { id: 'coach' },
    );

    expect(result.enrolled).toBe(1);
    expect(result.errors).toEqual([{ athleteId: 'bad', error: 'sin acceso' }]);
  });

  it('pasa fecha, días del lote y override por alumno', async () => {
    const { service, enrollRepo } = buildService();
    enrollRepo.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ programId: 'source', athleteId: 'a2', status: 'active' });

    const dto = Object.assign(new PlaceGroupProgramAthletesDto(), {
      athletes: [{ athleteId: 'a1' }, { athleteId: 'a2', fromProgramId: 'source' }],
      startDate: '2026-12-21',
      trainingDays: [0, 2, 4],
      perAthlete: [{ athleteId: 'a2', trainingDays: [1, 3, 5] }],
    });

    await service.placeAthletes('company-1', 'target', dto, { id: 'coach' });

    expect(service.enrollAthletes).toHaveBeenCalledWith(
      'company-1',
      'target',
      {
        athleteIds: ['a1'],
        trainingDays: [0, 2, 4],
        startDate: '2026-12-21',
      },
      expect.anything(),
      { skipAutoPublish: true },
    );
    expect(service.transferAthlete).toHaveBeenCalledWith(
      'company-1',
      'source',
      'a2',
      {
        targetProgramId: 'target',
        trainingDays: [1, 3, 5],
        startDate: '2026-12-21',
      },
      expect.anything(),
      { skipAutoPublish: true },
    );
  });
});
