# Writes a Specctra session for the route fixture. Coordinates in mm; SES units are 0.1 um, y negated.
import sys
out, which = sys.argv[1], sys.argv[2]
U = lambda v: int(round(v * 10000))
P = lambda x, y: f"{U(x)} {-U(y)}"
V = '"Via[0-1]_600:300_um"'
nets = {
  'VCC': {'w': 0.5, 'paths': [('F.Cu', [(102.225,102.995),(102.225,100.9),(111.17,100.9),(111.17,103.88)]),
                              ('F.Cu', [(111.17,100.9),(122.29,100.9),(122.29,102.66)])], 'vias': []},
  'GND': {'w': 0.5, 'paths': [('F.Cu', [(102.225,104.265),(104.8,104.265)]),
                              ('B.Cu', [(104.8,104.265),(104.8,106.42),(111.17,106.42),(113.0,106.42),(113.0,110.5),(124.5,110.5),(124.5,104.5),(123.25,104.5),(120.205,104.5)]),
                              ('F.Cu', [(120.205,104.5),(120.205,102.93)]),
                              ('F.Cu', [(123.25,104.5),(123.25,102.66)])],
          'vias': [(104.8,104.265),(120.205,104.5),(123.25,104.5)]},
  '/DIV': {'w': 0.25, 'paths': [('F.Cu', [(102.225,105.535),(103.8,105.535)]),
                               ('B.Cu', [(103.8,105.535),(103.8,102.0),(117.4,102.0)]),
                               ('F.Cu', [(117.4,102.0),(117.4,102.93)]),
                               ('F.Cu', [(116.245,102.93),(117.4,102.93),(118.555,102.93)])],
           'vias': [(103.8,105.535),(117.4,102.0)]},
  'SIG_IN': {'w': 0.25, 'paths': [('F.Cu', [(111.17,108.96),(114.595,108.96),(114.595,102.93)])], 'vias': []},
}
if which == 'partial':  # drop SIG_IN and the /DIV link to U1: two connections left
  del nets['SIG_IN']; nets['/DIV']['paths'] = nets['/DIV']['paths'][3:]; nets['/DIV']['vias'] = []
q = lambda n: f'"{n}"' if any(c in n for c in '/ ()') else n
lines = ['(session routed.ses', '  (base_design routed.dsn)', '  (routes', '    (resolution um 10)',
         '    (parser', '      (host_cad "KiCad\'s Pcbnew")', '      (host_version "10.0.8")', '    )',
         '    (library_out', f'      (padstack {V}', '        (shape (circle F.Cu 6000 0 0))', '        (shape (circle B.Cu 6000 0 0))',
         '        (attach off)', '      )', '    )', '    (network_out']
for name, n in nets.items():
  lines.append(f'      (net {q(name)}')
  for layer, pts in n['paths']:
    lines.append(f'        (wire (path {layer} {U(n["w"])} ' + ' '.join(P(x, y) for x, y in pts) + '))')
  for x, y in n['vias']:
    lines.append(f'        (via {V} {P(x, y)})')
  lines.append('      )')
lines += ['    )', '  )', ')']
open(out, 'w').write('\n'.join(lines) + '\n')
