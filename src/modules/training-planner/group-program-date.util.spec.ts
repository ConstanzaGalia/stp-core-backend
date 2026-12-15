import {
  mondayOfWeekContaining,
  resolveEnrollmentScheduleAnchor,
  scheduledDateForAthleteSlot,
} from './group-program-date.util';

describe('resolveEnrollmentScheduleAnchor', () => {
  it('usa el lunes de la semana de inscripción', () => {
    // 2026-12-15 es martes → lunes 2026-12-14
    expect(resolveEnrollmentScheduleAnchor('2026-12-15')).toBe('2026-12-14');
  });

  it('no se atrasa por un startDate de programa antiguo', () => {
    // Antes: max(programaViejo, lunesInscripcion). Ahora solo importa la inscripción.
    const enrollment = '2026-12-15';
    expect(resolveEnrollmentScheduleAnchor(enrollment)).toBe(
      mondayOfWeekContaining(enrollment),
    );
    expect(resolveEnrollmentScheduleAnchor(enrollment)).toBe('2026-12-14');
  });

  it('no se atrasa por un startDate de programa futuro', () => {
    // Inscribir hoy no debe esperar al startDate del programa.
    expect(resolveEnrollmentScheduleAnchor('2026-12-15')).toBe('2026-12-14');
  });
});

describe('scheduledDateForAthleteSlot con ancla de inscripción', () => {
  it('calcula sesión 1 desde el ancla del atleta', () => {
    // Lun=0, Mié=2, Vie=4 → sesión 1 = lunes de esa semana
    expect(
      scheduledDateForAthleteSlot('2026-12-14', 1, 1, [0, 2, 4]),
    ).toBe('2026-12-14');
    expect(
      scheduledDateForAthleteSlot('2026-12-14', 1, 2, [0, 2, 4]),
    ).toBe('2026-12-16');
  });
});
