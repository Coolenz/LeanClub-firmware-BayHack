"""Run the production BLE state machine with a simulated NimBLE event queue."""
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

here = Path(__file__).resolve().parent
with TemporaryDirectory() as folder:
    tmp = Path(folder)
    for header in ('esp_err.h', 'esp_log.h', 'sdkconfig.h', 'esp_timer.h',
                   'freertos/FreeRTOS.h', 'freertos/task.h', 'nimble/nimble_port.h',
                   'nimble/nimble_port_freertos.h', 'host/ble_hs.h', 'host/util/util.h',
                   'services/gap/ble_svc_gap.h', 'services/gatt/ble_svc_gatt.h'):
        (tmp/header).parent.mkdir(parents=True, exist_ok=True)
        (tmp/header).touch()
    binary = tmp/'ble_test.exe'
    subprocess.run(['gcc', '-std=c11', '-Wall', '-Wextra', '-Werror', '-Wno-unused-parameter',
                    '-I', tmp, '-I', here.parent/'main', here/'ble_host.c', '-o', binary], check=True)
    subprocess.run([binary], check=True)
