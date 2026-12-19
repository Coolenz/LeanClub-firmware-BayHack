#include "lean_imu.h"
// Each browser tracker instantiates a separate WASM module.
static LeanImu state;
static LeanResult out;
void seed(float w, float x, float y, float z, float hz) {
    if (!lean_imu_init(&state, (float[]){w,x,y,z}, hz)) __builtin_trap();
}
LeanResult *step(float dt,float x,float y,float z,float a,float b,float c) {
    if (!lean_imu_step(&state,(float[]){x,y,z},(float[]){a,b,c},dt,&out)) __builtin_trap();
    return &out;
}
