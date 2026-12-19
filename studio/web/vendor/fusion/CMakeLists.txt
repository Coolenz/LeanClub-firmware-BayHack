idf_component_register(SRCS "FusionAhrs.c" "lean_imu.c" INCLUDE_DIRS ".")
target_compile_definitions(${COMPONENT_LIB} PUBLIC FUSION_USE_NORMAL_SQRT)
