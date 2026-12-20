"""Build and run sensor.c against the offline I²C simulator."""
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess

here = Path(__file__).resolve().parent
with TemporaryDirectory() as folder:
    tmp = Path(folder)
    (tmp/'driver').mkdir()
    (tmp/'freertos').mkdir()
    for name in ('driver/i2c_master.h','esp_err.h','esp_timer.h','esp_rom_sys.h','sdkconfig.h','driver/gpio.h',
                 'freertos/FreeRTOS.h','freertos/task.h'):
        (tmp/name).touch()
    binary = tmp/'sensor_test.exe'
    subprocess.run(['gcc','-std=c11','-Wall','-Wextra','-Werror',
                    '-I',tmp,'-I',here.parent/'main',
                    here/'sensor_host.c',here.parent/'main'/'telemetry.c','-o',binary,'-lm'],check=True)
    subprocess.run([binary],check=True)
